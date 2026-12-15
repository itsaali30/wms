const express = require('express');
const router = express.Router();
const prisma = require('../config/db');
const { authenticateToken, requireRoles } = require('../middleware/auth');
const {
  triggerAutoAssignment,
  autoAssignRiderForBinPlacedOrder,
  resolveStockShelfForVariant,
  findDispatchStoreBins
} = require('../services/autoAssign.service');
const { emitToRole, emitToUser } = require('../services/socket.service');
const { logAudit } = require('../config/audit');
const { emitWarehouseEvent } = require('../config/kafka');
const { publishOrderStatusEvent } = require('../config/kafka');
const { cache } = require('../config/redis');

function parseScannedCode(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && (parsed.code || parsed.shelfCode || parsed.sku || parsed.barcode)) {
        return String(parsed.code || parsed.shelfCode || parsed.sku || parsed.barcode).trim();
      }
    } catch (e) {}
  }
  return str;
}

// Internal notification endpoint (called by Alif-Shop / Major Admin)
router.post('/internal-notify', (req, res) => {
  const { userId, event = 'order:assigned', ...rest } = req.body || {};
  if (userId) {
    emitToUser(Number(userId), event, rest);
  }
  res.json({ success: true });
});

// Apply auth to all picker routes below
router.use(authenticateToken);
router.use(requireRoles('picker', 'manager', 'superadmin', 'admin'));

// 1. Get active assigned picking task
router.get('/active-task', async (req, res) => {
  try {
    let staff = await prisma.staff.findFirst({ where: { UserID: req.user.userId } });
    if (!staff) {
      staff = await prisma.staff.create({
        data: { UserID: req.user.userId, StoreID: 1, RoleID: 4, Status: 'ACTIVE', JoiningDate: new Date() }
      });
    }

    const pickList = await prisma.pickLists.findFirst({
      where: {
        StaffID: staff.StaffID,
        Status: { in: ['ASSIGNED', 'PICKING', 'PACKING'] }
      },
      orderBy: { PickListID: 'desc' }
    });

    if (!pickList) {
      const dutyRaw = await cache.get(`wms:duty:${req.user.userId}`);
      const parsedDuty = dutyRaw ? (typeof dutyRaw === 'string' ? JSON.parse(dutyRaw) : dutyRaw) : null;
      const isDutyReady = parsedDuty ? (parsedDuty.duty === 'ON' && !parsedDuty.onBreak) : true;

      if (isDutyReady) {
        await triggerAutoAssignment(staff.StoreID || 1);
      }
      const recheck = await prisma.pickLists.findFirst({
        where: { StaffID: staff.StaffID, Status: { in: ['ASSIGNED', 'PICKING', 'PACKING'] } },
        orderBy: { PickListID: 'desc' }
      });
      if (recheck) return res.json(await formatPickListResponse(recheck));
      return res.json({ success: true, activeTask: null, message: 'No active orders assigned.' });
    }

    res.json(await formatPickListResponse(pickList));
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

async function formatPickListResponse(pickList) {
  const items = await prisma.pickListItems.findMany({
    where: { PickListID: pickList.PickListID },
    orderBy: { ItemID: 'asc' }
  });

  const enrichedItems = await Promise.all(
    items.map(async (item) => {
      const variant = await prisma.variants.findUnique({
        where: { VariantID: item.VariantID }
      });
      const product = variant ? await prisma.products.findUnique({
        where: { ProductID: variant.ProductID }
      }) : null;

      let shelfId = item.ShelfID;
      let shelfCode = null;
      let shelfStoreName = null;

      if (!item.BinScanned) {
        const resolved = await resolveStockShelfForVariant(item.VariantID, item.ShelfID);
        shelfId = resolved.shelfId;
        shelfCode = resolved.shelfCode;
        shelfStoreName = resolved.storeName;
        if (shelfId !== item.ShelfID) {
          await prisma.pickListItems.update({
            where: { ItemID: item.ItemID },
            data: { ShelfID: shelfId }
          }).catch(() => {});
        }
      } else {
        const shelf = await prisma.shelves.findUnique({ where: { ShelfID: item.ShelfID } });
        const store = shelf ? await prisma.stores.findUnique({ where: { StoreID: shelf.StoreID } }).catch(() => null) : null;
        shelfCode = shelf?.ShelfCode || `BIN-S${String(item.ShelfID).padStart(2, '0')}`;
        shelfStoreName = store?.StoreName || 'Store';
      }

      return {
        itemId: item.ItemID,
        pickListId: item.PickListID,
        variantId: item.VariantID,
        productName: product?.ProductName || `Item #${item.VariantID}`,
        uom: variant?.Unit || '1 pack',
        sku: variant?.SKU || `SKU-${item.VariantID}`,
        barcode: variant?.SKU || `BARCODE-${item.VariantID}`,
        weight: variant?.Weight || 0.5,
        imageUrl: variant?.ImageURL || product?.ImageURL || 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=200&q=80',
        shelfId,
        shelfCode,
        shelfStoreName,
        qtyToPick: item.QtyToPick || 1,
        qtyPicked: item.QtyPicked || 0,
        binScanned: Boolean(item.BinScanned),
        status: item.Status || 'PENDING',
        targetSeconds: 75
      };
    })
  );

  const order = await prisma.orders.findUnique({
    where: { OrderID: pickList.OrderID }
  });
  const customer = order?.CustomerID
    ? await prisma.customers.findUnique({ where: { CustomerID: order.CustomerID } }).catch(() => null)
    : null;
  const address = order?.AddressID
    ? await prisma.customerAddresses.findUnique({ where: { AddressID: order.AddressID } }).catch(() => null)
    : null;

  const totalItems = enrichedItems.reduce((acc, i) => acc + i.qtyToPick, 0);
  const totalPicked = enrichedItems.reduce((acc, i) => acc + i.qtyPicked, 0);
  const allItemsPicked = enrichedItems.length > 0 && totalPicked >= totalItems;

  let dispatchBinCode = pickList.DispatchBinCode || order?.DispatchBinID || null;
  let pickListStatus = pickList.Status || 'ASSIGNED';
  let orderStatus = order?.Status || 'PICKING';
  const dispatchInfo = await findDispatchStoreBins(pickList.OrderID);

  if (allItemsPicked) {
    const validDispatchCodes = new Set(dispatchInfo.bins.map((b) => b.shelfCode.toUpperCase()));
    const hasValidAssignedBin = dispatchBinCode && validDispatchCodes.has(String(dispatchBinCode).trim().toUpperCase());

    if (!hasValidAssignedBin && dispatchInfo.emptyBin) {
      dispatchBinCode = dispatchInfo.emptyBin.shelfCode;
      pickListStatus = 'PACKING';
      orderStatus = 'PACKING';

      await prisma.pickLists.update({
        where: { PickListID: pickList.PickListID },
        data: { DispatchBinCode: dispatchBinCode, Status: 'PACKING' }
      }).catch(() => {});

      await prisma.orders.update({
        where: { OrderID: pickList.OrderID },
        data: { Status: 'PACKING', DispatchBinID: dispatchBinCode }
      }).catch(() => {});
    }
  }

  return {
    success: true,
    activeTask: {
      pickListId: pickList.PickListID,
      orderId: pickList.OrderID,
      orderNo: `ALIF-${String(pickList.OrderID).padStart(5, '0')}`,
      orderType: order?.OrderType || 'NORMAL',
      status: pickListStatus,
      orderStatus,
      customerName: customer?.Name || `Customer #${order?.CustomerID || 1}`,
      customerPhone: customer?.Phone || '',
      customerAddress: address
        ? [address.AddressLine1, address.Area, address.City].filter(Boolean).join(', ')
        : 'Dark Store Delivery',
      dispatchBinCode,
      dispatchStoreId: dispatchInfo.dispatchStoreId,
      dispatchStoreName: dispatchInfo.dispatchStoreName,
      dispatchShelvesPath: dispatchInfo.dispatchStoreId ? `/admin/shelves/${dispatchInfo.dispatchStoreId}` : null,
      dispatchBins: dispatchInfo.bins,
      allDispatchBinsOccupied: dispatchInfo.allOccupied,
      acceptedAt: pickList.AcceptedAt,
      createdAt: pickList.CreatedAt,
      customerOrder: order,
      items: enrichedItems,
      totalItems,
      totalPicked
    }
  };
}

// 1A. Accept Pick Task (manual click OR auto-accepted after 20s)
router.post('/accept-task', async (req, res) => {
  try {
    const { pickListId, autoAccepted = false } = req.body;
    const pickList = await prisma.pickLists.findUnique({ where: { PickListID: Number(pickListId) } });
    if (!pickList) return res.status(404).json({ success: false, message: 'PickList not found.' });

    const now = new Date();
    await prisma.pickLists.update({
      where: { PickListID: pickList.PickListID },
      data: { Status: 'PICKING', AcceptedAt: pickList.AcceptedAt || now }
    });

    await prisma.orders.update({
      where: { OrderID: pickList.OrderID },
      data: { Status: 'PICKING', PickerAcceptedAt: now }
    });

    await prisma.orderStatusHistory.create({
      data: {
        OrderID: pickList.OrderID,
        Status: 'PICKING',
        Location: `Store #${pickList.StoreID}`,
        Comment: autoAccepted ? 'Picker auto-accepted after 20s timer' : 'Picker accepted order',
        Timestamp: now
      }
    });

    await publishOrderStatusEvent({
      orderId: pickList.OrderID,
      stage: 'PICKING',
      stageIndex: 1,
      statusLabel: 'Picker Collecting Items',
      countdownSeconds: 480,
      note: autoAccepted ? 'Picker auto-accepted after 20s timer' : 'Picker accepted order'
    });

    res.json(await formatPickListResponse({ ...pickList, Status: 'PICKING', AcceptedAt: now }));
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 1B. Reject / Pass Pick Task (returns order to queue & reassigns to another free picker)
async function handleRejectOrPassTask(req, res) {
  try {
    const { pickListId } = req.body;
    const pickList = await prisma.pickLists.findUnique({ where: { PickListID: Number(pickListId) } });
    if (!pickList) return res.status(404).json({ success: false, message: 'PickList not found.' });

    await prisma.pickLists.update({
      where: { PickListID: pickList.PickListID },
      data: { Status: 'PENDING_REASSIGN', StaffID: 0, DispatchBinCode: null }
    });

    await prisma.orders.update({
      where: { OrderID: pickList.OrderID },
      data: { Status: 'PLACED', PickerStaffID: null, PickerUserID: null, DispatchBinID: null }
    });

    await cache.del(`wms:active_pick:${req.user.userId}`);
    // Brief cooldown so the same order doesn't bounce right back to the picker who just rejected it
    await cache.set(`wms:rejected_order:${req.user.userId}:${pickList.OrderID}`, '1', 45);

    await prisma.orderStatusHistory.create({
      data: {
        OrderID: pickList.OrderID,
        Status: 'PLACED',
        Location: `Store #${pickList.StoreID}`,
        Comment: `Picker #${req.user.userId} rejected/passed order; searching for another free picker`,
        Timestamp: new Date()
      }
    });

    const assignResult = await triggerAutoAssignment(pickList.StoreID, {
      excludeUserIds: [req.user.userId]
    });

    res.json({
      success: true,
      rejected: true,
      message: assignResult.assigned > 0
        ? 'Order rejected and reassigned to another free picker.'
        : 'Order rejected and returned to queue.',
      reassigned: assignResult.assigned > 0
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

router.post('/pass-task', handleRejectOrPassTask);
router.post('/reject-task', handleRejectOrPassTask);

// 2A. Scan Bin / Shelf Location before scanning Item
router.post('/scan-bin', async (req, res) => {
  try {
    const { itemId, scannedBin } = req.body;
    if (!itemId || !scannedBin) {
      return res.status(400).json({ success: false, message: 'Item ID and scanned bin location are required.' });
    }

    const item = await prisma.pickListItems.findUnique({ where: { ItemID: Number(itemId) } });
    if (!item) return res.status(404).json({ success: false, message: 'Pick item not found.' });

    const resolved = await resolveStockShelfForVariant(item.VariantID, item.ShelfID);
    const targetShelfId = item.ShelfID !== resolved.shelfId ? resolved.shelfId : item.ShelfID;
    const shelf = await prisma.shelves.findUnique({ where: { ShelfID: targetShelfId } });
    const expectedBin = shelf?.ShelfCode || resolved.shelfCode || `BIN-S${String(targetShelfId).padStart(2, '0')}`;
    const validBins = [
      expectedBin.trim().toLowerCase(),
      `bin-s${String(targetShelfId).padStart(2, '0')}`.toLowerCase(),
      `shelf-${targetShelfId}`.toLowerCase(),
      String(targetShelfId)
    ];

    const parsedScan = parseScannedCode(scannedBin);
    const cleanScanned = parsedScan.toLowerCase();
    if (!validBins.includes(cleanScanned)) {
      return res.status(400).json({
        success: false,
        matched: false,
        message: `❌ Wrong Bin! Scanned '${parsedScan}', expected Bin '${expectedBin}'.`
      });
    }

    const updated = await prisma.pickListItems.update({
      where: { ItemID: item.ItemID },
      data: { BinScanned: true, ShelfID: targetShelfId }
    });

    res.json({
      success: true,
      matched: true,
      message: `✅ Bin '${expectedBin}' verified! Now scan the item.`,
      item: updated
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 2B. Barcode Scan & Verification for Item (requires BinScanned first, capped at QtyToPick)
router.post('/scan-item', async (req, res) => {
  try {
    const { itemId, scannedBarcode, durationSeconds } = req.body;
    if (!itemId || !scannedBarcode) {
      return res.status(400).json({ success: false, message: 'Item ID and scanned barcode are required.' });
    }

    const item = await prisma.pickListItems.findUnique({
      where: { ItemID: Number(itemId) }
    });
    if (!item) {
      return res.status(404).json({ success: false, message: 'Pick item not found.' });
    }

    if (!item.BinScanned) {
      const shelf = await prisma.shelves.findUnique({ where: { ShelfID: item.ShelfID } });
      const expectedBin = shelf?.ShelfCode || `BIN-S${String(item.ShelfID).padStart(2, '0')}`;
      return res.status(400).json({
        success: false,
        message: `Pehle Bin Location (${expectedBin}) scan karein, phir item scan karein!`
      });
    }

    const currentPicked = item.QtyPicked || 0;
    const maxQty = item.QtyToPick || 1;
    if (currentPicked >= maxQty) {
      return res.status(400).json({
        success: false,
        message: `Max ordered quantity (${maxQty}) already scanned! Next item par jayein.`
      });
    }

    const variant = await prisma.variants.findUnique({
      where: { VariantID: item.VariantID }
    });

    const validBarcodes = [
      (variant?.SKU || '').trim().toLowerCase(),
      `barcode-${item.VariantID}`.toLowerCase(),
      `sku-${item.VariantID}`.toLowerCase(),
      String(item.VariantID)
    ];

    const parsedScan = parseScannedCode(scannedBarcode);
    const cleanScanned = parsedScan.toLowerCase();
    const isMatch = validBarcodes.includes(cleanScanned);

    if (!isMatch) {
      return res.status(400).json({
        success: false,
        matched: false,
        message: `❌ Barcode Mismatch! Scanned '${parsedScan}'. Expected SKU: '${variant?.SKU || 'SKU-' + item.VariantID}'.`
      });
    }

    const newQtyPicked = currentPicked + 1;
    const isCompleted = newQtyPicked >= maxQty;

    const updatedItem = await prisma.pickListItems.update({
      where: { ItemID: item.ItemID },
      data: {
        QtyPicked: newQtyPicked,
        Status: isCompleted ? 'PICKED' : 'PARTIAL'
      }
    });

    const speedRating = (durationSeconds && durationSeconds <= 90) ? 'EXCELLENT' : (durationSeconds <= 120 ? 'GOOD' : 'SLOW');

    await logAudit({
      userId: req.user.userId,
      action: 'SCAN_PICK_ITEM',
      tableName: 'PickListItems',
      recordId: item.ItemID,
      details: {
        barcode: parsedScan,
        variantId: item.VariantID,
        qtyPicked: newQtyPicked,
        maxQty,
        speedRating
      }
    });

    // Check if ALL items in this PickList are now picked -> auto-allocate empty Dispatch Bin from Dispatch Store
    const allItems = await prisma.pickListItems.findMany({ where: { PickListID: item.PickListID } });
    const allItemsPicked = allItems.length > 0 && allItems.every((it) => (it.QtyPicked || 0) >= (it.QtyToPick || 1));
    let dispatchBinCode = null;
    let allDispatchBinsOccupied = false;

    if (allItemsPicked) {
      const pickList = await prisma.pickLists.findUnique({ where: { PickListID: item.PickListID } });
      if (pickList) {
        const dispatchInfo = await findDispatchStoreBins(pickList.OrderID);
        const validCodes = new Set(dispatchInfo.bins.map((b) => b.shelfCode.toUpperCase()));
        if (pickList.DispatchBinCode && validCodes.has(pickList.DispatchBinCode.trim().toUpperCase())) {
          dispatchBinCode = pickList.DispatchBinCode;
        } else if (dispatchInfo.emptyBin) {
          dispatchBinCode = dispatchInfo.emptyBin.shelfCode;
          await prisma.pickLists.update({
            where: { PickListID: pickList.PickListID },
            data: { DispatchBinCode: dispatchBinCode, Status: 'PACKING' }
          });
          await prisma.orders.update({
            where: { OrderID: pickList.OrderID },
            data: { Status: 'PACKING', DispatchBinID: dispatchBinCode }
          });
          await prisma.orderStatusHistory.create({
            data: {
              OrderID: pickList.OrderID,
              Status: 'PACKED',
              Location: dispatchBinCode,
              Comment: `All items picked; place order in empty Dispatch Bin ${dispatchBinCode}`,
              Timestamp: new Date()
            }
          });
          await publishOrderStatusEvent({
            orderId: pickList.OrderID,
            stage: 'PACKED',
            stageIndex: 1,
            statusLabel: 'Order Packed',
            dispatchBinId: dispatchBinCode,
            countdownSeconds: 435,
            note: `Items picked; placing in empty dispatch bin ${dispatchBinCode}`
          });
        } else {
          allDispatchBinsOccupied = dispatchInfo.allOccupied;
        }
      }
    }

    res.json({
      success: true,
      matched: true,
      allItemsPicked,
      dispatchBinCode,
      allDispatchBinsOccupied,
      message: allItemsPicked
        ? (dispatchBinCode
            ? `✅ All items complete! Empty Dispatch Bin [${dispatchBinCode}] par items rakhein aur bin scan karein.`
            : `✅ All items complete! Dispatch Store bin check karein.`)
        : (isCompleted
            ? `✅ Item complete (${newQtyPicked}/${maxQty})! Next item par jayein.`
            : `✅ Scanned ${newQtyPicked}/${maxQty} — ${maxQty - newQtyPicked} more scan(s) required.`),
      item: updatedItem,
      speedRating
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 3A. Request Empty Dispatch Bin from Major Dispatch Store (/admin/shelves/:id)
router.post('/request-dispatch-bin', async (req, res) => {
  try {
    const { pickListId } = req.body;
    if (!pickListId) return res.status(400).json({ success: false, message: 'PickList ID is required.' });

    const pickList = await prisma.pickLists.findUnique({ where: { PickListID: Number(pickListId) } });
    if (!pickList) return res.status(404).json({ success: false, message: 'PickList not found.' });

    const items = await prisma.pickListItems.findMany({ where: { PickListID: pickList.PickListID } });
    const unpicked = items.filter((i) => (i.QtyPicked || 0) < (i.QtyToPick || 1));
    if (unpicked.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Scan all items first! ${unpicked.length} item(s) remaining.`
      });
    }

    const dispatchInfo = await findDispatchStoreBins(pickList.OrderID);
    const validCodes = new Set(dispatchInfo.bins.map((b) => b.shelfCode.toUpperCase()));
    let dispatchBinCode = (pickList.DispatchBinCode && validCodes.has(pickList.DispatchBinCode.trim().toUpperCase()))
      ? pickList.DispatchBinCode
      : null;

    if (!dispatchBinCode) {
      if (!dispatchInfo.emptyBin) {
        return res.status(400).json({
          success: false,
          allOccupied: true,
          dispatchBins: dispatchInfo.bins,
          message: `Dispatch Store (${dispatchInfo.dispatchStoreName}) me abhi koi khali bin nahi hai! Rider pickup hone dein ya /admin/shelves/${dispatchInfo.dispatchStoreId || 6} me bin add karein.`
        });
      }
      dispatchBinCode = dispatchInfo.emptyBin.shelfCode;
    }

    await prisma.pickLists.update({
      where: { PickListID: pickList.PickListID },
      data: { DispatchBinCode: dispatchBinCode, Status: 'PACKING' }
    });

    await prisma.orders.update({
      where: { OrderID: pickList.OrderID },
      data: { Status: 'PACKING', DispatchBinID: dispatchBinCode }
    });

    await prisma.orderStatusHistory.create({
      data: {
        OrderID: pickList.OrderID,
        Status: 'PACKED',
        Location: dispatchBinCode,
        Comment: `All items picked & packed; place order in ${dispatchBinCode}`,
        Timestamp: new Date()
      }
    });

    await publishOrderStatusEvent({
      orderId: pickList.OrderID,
      stage: 'PACKED',
      stageIndex: 1,
      statusLabel: 'Order Packed',
      dispatchBinId: dispatchBinCode,
      countdownSeconds: 435,
      note: `Items packed; placing in ${dispatchBinCode}`
    });

    res.json({
      success: true,
      dispatchBinCode,
      dispatchStoreId: dispatchInfo.dispatchStoreId,
      dispatchStoreName: dispatchInfo.dispatchStoreName,
      dispatchBins: dispatchInfo.bins,
      message: `Empty Dispatch Bin [${dispatchBinCode}] me items rakhein aur Bin scan karein!`
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 3B. Scan Dispatch Bin to complete Order-Placed (Picker complete -> Auto-assign Rider; next order fetched on OK Ready)
router.post('/confirm-bin-placed', async (req, res) => {
  try {
    const { pickListId, scannedBinId } = req.body;
    if (!pickListId || !scannedBinId) {
      return res.status(400).json({ success: false, message: 'PickList ID and Dispatch Bin ID scan are required.' });
    }

    const pickList = await prisma.pickLists.findUnique({ where: { PickListID: Number(pickListId) } });
    if (!pickList) return res.status(404).json({ success: false, message: 'PickList not found.' });

    const dispatchInfo = await findDispatchStoreBins(pickList.OrderID);
    const validCodes = new Set(dispatchInfo.bins.map((b) => b.shelfCode.toUpperCase()));
    let expectedBin = (pickList.DispatchBinCode || '').trim();
    if (!expectedBin || (validCodes.size > 0 && !validCodes.has(expectedBin.toUpperCase()))) {
      expectedBin = dispatchInfo.emptyBin?.shelfCode || expectedBin || `DISPATCH-BIN-0${(pickList.OrderID % 6) + 1}`;
    }

    const parsedScan = parseScannedCode(scannedBinId);
    if (parsedScan.toUpperCase() !== expectedBin.toUpperCase()) {
      return res.status(400).json({
        success: false,
        message: `❌ Wrong Dispatch Bin! Scanned '${parsedScan}', expected '${expectedBin}'.`
      });
    }

    const now = new Date();
    await prisma.pickLists.update({
      where: { PickListID: pickList.PickListID },
      data: { Status: 'COMPLETED', DispatchBinCode: expectedBin, BinPlacedAt: now }
    });

    await prisma.orders.update({
      where: { OrderID: pickList.OrderID },
      data: { Status: 'BIN_PLACED', DispatchBinID: expectedBin, BinPlacedAt: now }
    });

    await prisma.orderStatusHistory.create({
      data: {
        OrderID: pickList.OrderID,
        Status: 'BIN_PLACED',
        Location: expectedBin,
        Comment: `Picker placed order in Dispatch Bin ${expectedBin}`,
        Timestamp: now
      }
    });

    // Update picker LastActiveAt so auto-assign knows they just completed an order
    await prisma.users.update({
      where: { UserID: req.user.userId },
      data: { LastActiveAt: now }
    }).catch(() => {});

    await cache.del(`wms:active_pick:${req.user.userId}`);

    // Auto-assign a free rider for this BIN_PLACED order!
    const riderAssign = await autoAssignRiderForBinPlacedOrder(pickList.OrderID);

    await logAudit({
      userId: req.user.userId,
      action: 'CONFIRM_BIN_PLACED',
      tableName: 'PickLists',
      recordId: pickList.PickListID,
      details: { orderId: pickList.OrderID, dispatchBinCode: expectedBin, riderAssigned: riderAssign }
    });

    await emitWarehouseEvent('wms.picking.completed', {
      orderId: pickList.OrderID,
      pickListId: pickList.PickListID,
      dispatchBinCode: expectedBin,
      pickerId: req.user.userId,
      summary: `Order #${pickList.OrderID} placed in ${expectedBin}`
    });

    await publishOrderStatusEvent({
      orderId: pickList.OrderID,
      stage: 'BIN_PLACED',
      stageIndex: 1,
      statusLabel: 'Packed & Placed in Dispatch Bin',
      dispatchBinId: expectedBin,
      countdownSeconds: 420,
      note: `Order placed in ${expectedBin}`
    });

    // Assign pending orders to OTHER free pickers now; this picker gets next order when clicking "OK - Ready for Next Order"
    setTimeout(async () => {
      await triggerAutoAssignment(pickList.StoreID, { excludeUserIds: [req.user.userId] });
    }, 300);

    res.json({
      success: true,
      orderId: pickList.OrderID,
      orderNo: `ALIF-${String(pickList.OrderID).padStart(5, '0')}`,
      dispatchBinCode: expectedBin,
      riderAssigned: riderAssign.assigned,
      riderName: riderAssign.riderName || null,
      message: riderAssign.assigned
        ? `🎉 Order placed in ${expectedBin}! Rider ${riderAssign.riderName} auto-assigned.`
        : `🎉 Order placed in ${expectedBin}! Waiting for free rider.`
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Keep legacy /complete-pick working as alias that sets BIN_PLACED & assigns rider
router.post('/complete-pick', async (req, res) => {
  try {
    const { pickListId } = req.body;
    if (!pickListId) return res.status(400).json({ success: false, message: 'PickList ID is required.' });
    const pickList = await prisma.pickLists.findUnique({ where: { PickListID: Number(pickListId) } });
    if (!pickList) return res.status(404).json({ success: false, message: 'PickList not found.' });

    const expectedBin = pickList.DispatchBinCode || `DISPATCH-BIN-0${(pickList.OrderID % 6) + 1}`;
    const now = new Date();
    await prisma.pickLists.update({
      where: { PickListID: pickList.PickListID },
      data: { Status: 'COMPLETED', DispatchBinCode: expectedBin, BinPlacedAt: now }
    });
    await prisma.orders.update({
      where: { OrderID: pickList.OrderID },
      data: { Status: 'BIN_PLACED', DispatchBinID: expectedBin, BinPlacedAt: now }
    });
    await prisma.users.update({ where: { UserID: req.user.userId }, data: { LastActiveAt: now } }).catch(() => {});
    await cache.del(`wms:active_pick:${req.user.userId}`);
    const riderAssign = await autoAssignRiderForBinPlacedOrder(pickList.OrderID);
    setTimeout(() => triggerAutoAssignment(pickList.StoreID), 400);

    res.json({
      success: true,
      dispatchBinCode: expectedBin,
      riderAssigned: riderAssign.assigned,
      message: `🎉 Order placed in ${expectedBin}!`
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 4. Real Customer Return Picking / Inspection Tasks from PostgreSQL
router.get('/return-tasks', async (req, res) => {
  try {
    const returns = await prisma.orderReturns.findMany({
      where: {
        Status: { in: ['PENDING', 'PICKUP_ASSIGNED', 'PICKED_UP', 'APPROVED'] }
      },
      orderBy: { ReturnID: 'desc' },
      take: 25
    });

    const enriched = [];
    for (const r of returns) {
      const rItems = await prisma.orderReturnItems.findMany({ where: { ReturnID: r.ReturnID } });
      const cust = await prisma.customers.findUnique({ where: { CustomerID: r.CustomerID } }).catch(() => null);
      const rUser = r.RiderUserID ? await prisma.users.findUnique({ where: { UserID: r.RiderUserID } }).catch(() => null) : null;
      const firstItem = rItems[0];
      let productName = 'Returned Item';
      let shelfCode = 'BIN-S01';
      if (firstItem) {
        const oi = await prisma.orderItems.findUnique({ where: { OrderItemID: firstItem.OrderItemID } }).catch(() => null);
        const v = oi ? await prisma.variants.findUnique({ where: { VariantID: oi.VariantID } }).catch(() => null) : null;
        const p = v ? await prisma.products.findUnique({ where: { ProductID: v.ProductID } }).catch(() => null) : null;
        const sh = await prisma.shelves.findUnique({ where: { ShelfID: firstItem.ShelfID || v?.ShelfID || 1 } }).catch(() => null);
        productName = p?.ProductName || `Item #${firstItem.OrderItemID}`;
        shelfCode = sh?.ShelfCode || `BIN-S0${firstItem.ShelfID || 1}`;
      }
      enriched.push({
        returnId: r.ReturnID,
        returnNo: `RET-${String(r.ReturnID).padStart(5, '0')}`,
        orderId: r.OrderID,
        productName,
        shelfCode,
        qty: rItems.reduce((s, it) => s + (it.Qty || 1), 0) || 1,
        customerName: cust?.Name || `Customer #${r.CustomerID}`,
        riderName: rUser ? `${rUser.UserNameFirst} ${rUser.UserNameLast || ''}`.trim() : 'Unassigned',
        reason: r.Reason || 'Customer Return',
        status: r.Status
      });
    }

    res.json({ success: true, returns: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/pick-return', async (req, res) => {
  try {
    const { returnId, scannedBinBarcode, returnDockCode } = req.body;
    if (!returnId || !scannedBinBarcode) {
      return res.status(400).json({ success: false, message: 'Return ID and scanned bin barcode are required.' });
    }

    const numericId = Number(String(returnId).replace(/[^0-9]/g, ''));
    const ret = numericId ? await prisma.orderReturns.findUnique({ where: { ReturnID: numericId } }).catch(() => null) : null;
    if (ret) {
      await prisma.orderReturns.update({
        where: { ReturnID: ret.ReturnID },
        data: { Status: 'COMPLETED', DispatchBinID: scannedBinBarcode }
      });
      await prisma.orderStatusHistory.create({
        data: {
          OrderID: ret.OrderID,
          Status: 'RETURN_COMPLETED',
          Location: scannedBinBarcode,
          Comment: `Return RET-${String(ret.ReturnID).padStart(5, '0')} verified & placed in ${scannedBinBarcode}`,
          Timestamp: new Date()
        }
      });
    }

    await logAudit({
      userId: req.user.userId,
      action: 'CUSTOMER_RETURN_PICK',
      tableName: 'OrderReturns',
      recordId: numericId || 0,
      details: { returnId, scannedBinBarcode, returnDockCode: returnDockCode || 'RETURN-DOCK-A' }
    });

    res.json({
      success: true,
      message: `✅ Return #${returnId} verified and placed at [${scannedBinBarcode}]`
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
