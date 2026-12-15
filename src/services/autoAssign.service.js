const prisma = require('../config/db');
const { cache } = require('../config/redis');
const { emitToUser, emitToRole } = require('./socket.service');
const { logAudit } = require('../config/audit');
const { emitWarehouseEvent, publishOrderStatusEvent } = require('../config/kafka');

/**
 * Notify Rider App (localhost:3002) over internal HTTP when an order reaches BIN_PLACED & gets assigned to a rider.
 */
async function notifyRiderApp(riderId, payload) {
  const urls = [
    process.env.RIDER_URL ? `${process.env.RIDER_URL}/api/orders/internal-notify` : null,
    'http://alif-delivery:3002/api/orders/internal-notify',
    'http://localhost:3002/api/orders/internal-notify'
  ].filter(Boolean);

  for (const url of urls) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riderId, ...payload }),
        signal: controller.signal
      });
      clearTimeout(t);
      if (res.ok) return true;
    } catch (e) {}
  }
  return false;
}

/**
 * Resolve the actual stock shelf (bin) for a variant from Stocks, preferring non-Floor sellable shelves (e.g., Onstock).
 */
async function resolveStockShelfForVariant(variantId, fallbackShelfId = 1) {
  const vId = Number(variantId);
  const variant = vId ? await prisma.variants.findUnique({ where: { VariantID: vId } }).catch(() => null) : null;

  const stocks = vId
    ? await prisma.stocks.findMany({
        where: { VariantID: vId, OnHandQty: { gt: 0 } },
        orderBy: [{ OnHandQty: 'desc' }, { StockID: 'asc' }]
      })
    : [];

  let chosenShelfId = null;
  if (stocks.length > 0) {
    const storeIds = [...new Set(stocks.map((s) => s.StoreID))];
    const stores = await prisma.stores.findMany({ where: { StoreID: { in: storeIds } } });
    const storeMap = new Map(stores.map((s) => [s.StoreID, s]));

    const isBlockedStore = (st) => {
      if (!st) return false;
      const n = String(st.StoreName || '').toLowerCase();
      const t = String(st.Type || '').toLowerCase();
      return ['dispatch', 'expired', 'damange', 'damage', 'return'].some((k) => n.includes(k) || t.includes(k));
    };
    const isFloorStore = (st) => {
      if (!st) return false;
      const n = String(st.StoreName || '').toLowerCase();
      const t = String(st.Type || '').toLowerCase();
      return n.includes('floor') || t === 'floor';
    };

    const sellableNonFloor = stocks.find((s) => {
      const st = storeMap.get(s.StoreID);
      return !isBlockedStore(st) && !isFloorStore(st);
    });
    const sellableAny = stocks.find((s) => !isBlockedStore(storeMap.get(s.StoreID)));
    const pickedStock = sellableNonFloor || sellableAny || null;
    if (pickedStock) chosenShelfId = pickedStock.ShelfID;
  }

  const finalShelfId = chosenShelfId || variant?.ShelfID || fallbackShelfId || 1;
  const shelf = await prisma.shelves.findUnique({ where: { ShelfID: Number(finalShelfId) } }).catch(() => null);
  const store = shelf ? await prisma.stores.findUnique({ where: { StoreID: shelf.StoreID } }).catch(() => null) : null;

  return {
    shelfId: shelf?.ShelfID || Number(finalShelfId),
    shelfCode: shelf?.ShelfCode || `BIN-S${String(finalShelfId).padStart(2, '0')}`,
    storeId: store?.StoreID || shelf?.StoreID || 1,
    storeName: store?.StoreName || 'Floor'
  };
}

/**
 * Find Dispatch Store (http://localhost:3000/admin/shelves/:id) and check which bins are empty (khali) vs occupied.
 */
async function findDispatchStoreBins(excludeOrderId = null) {
  const dispatchStore = await prisma.stores.findFirst({
    where: {
      OR: [
        { StoreName: { equals: 'dispatch', mode: 'insensitive' } },
        { StoreName: { contains: 'dispatch', mode: 'insensitive' } },
        { Type: { equals: 'dispatch', mode: 'insensitive' } }
      ]
    },
    orderBy: { StoreID: 'asc' }
  });

  if (!dispatchStore) {
    return {
      dispatchStore: null,
      dispatchStoreId: null,
      dispatchStoreName: 'Dispatch Store',
      bins: [],
      emptyBin: null,
      allOccupied: false
    };
  }

  const shelves = await prisma.shelves.findMany({
    where: { StoreID: dispatchStore.StoreID },
    orderBy: { ShelfID: 'asc' }
  });

  const activeBinOrders = await prisma.orders.findMany({
    where: {
      DispatchBinID: { not: null },
      Status: { in: ['PACKING', 'BIN_PLACED', 'ASSIGNED', 'ACCEPTED', 'ARRIVED_AT_STORE', 'READY_FOR_PICKUP'] },
      ...(excludeOrderId ? { OrderID: { not: Number(excludeOrderId) } } : {})
    },
    select: { OrderID: true, DispatchBinID: true, Status: true }
  });

  const activePickLists = await prisma.pickLists.findMany({
    where: {
      DispatchBinCode: { not: null },
      Status: { in: ['ASSIGNED', 'PICKING', 'PACKING'] },
      ...(excludeOrderId ? { OrderID: { not: Number(excludeOrderId) } } : {})
    },
    select: { PickListID: true, OrderID: true, DispatchBinCode: true, Status: true }
  });

  const dispatchStocks = await prisma.stocks.findMany({
    where: { StoreID: dispatchStore.StoreID, OnHandQty: { gt: 0 } },
    select: { ShelfID: true, OnHandQty: true }
  });

  const bins = shelves.map((sh) => {
    const code = (sh.ShelfCode || `BIN-${sh.ShelfID}`).trim();
    const codeUpper = code.toUpperCase();
    const orderMatch = activeBinOrders.find((o) => String(o.DispatchBinID || '').trim().toUpperCase() === codeUpper);
    const pickMatch = activePickLists.find((p) => String(p.DispatchBinCode || '').trim().toUpperCase() === codeUpper);
    const stockUnits = dispatchStocks
      .filter((s) => s.ShelfID === sh.ShelfID)
      .reduce((sum, s) => sum + (s.OnHandQty || 0), 0);

    const occupiedByOrderId = orderMatch?.OrderID || pickMatch?.OrderID || null;
    const isEmpty = !orderMatch && !pickMatch && stockUnits === 0;

    return {
      shelfId: sh.ShelfID,
      shelfCode: code,
      storeId: dispatchStore.StoreID,
      storeName: dispatchStore.StoreName,
      level: sh.Level ?? 1,
      position: sh.Position ?? 1,
      isEmpty,
      occupiedByOrderId,
      stockUnits
    };
  });

  const emptyBin = bins.find((b) => b.isEmpty) || null;

  return {
    dispatchStore,
    dispatchStoreId: dispatchStore.StoreID,
    dispatchStoreName: dispatchStore.StoreName || 'dispatch',
    bins,
    emptyBin,
    allOccupied: bins.length > 0 && !emptyBin
  };
}

/**
 * Checks for free/online/logged-in pickers and assigns pending orders automatically.
 */
async function triggerAutoAssignment(storeId = null, options = {}) {
  try {
    const excludeUserIds = options.excludeUserIds || [];

    // 1. Get all active users with role 'picker'
    const pickers = await prisma.users.findMany({
      where: {
        Role: { equals: 'picker', mode: 'insensitive' },
        IsActive: true
      },
      orderBy: [{ IsOnline: 'desc' }, { LastActiveAt: 'desc' }, { UserID: 'asc' }]
    });

    if (!pickers.length) return { assigned: 0, message: 'No active pickers found' };

    // 2. Filter pickers who are free (no active ASSIGNED/PICKING/PACKING picklist) and Duty ON or Online
    const availablePickers = [];
    for (const picker of pickers) {
      if (excludeUserIds.includes(picker.UserID)) continue;
      const dutyKey = `wms:duty:${picker.UserID}`;
      const dutyData = await cache.get(dutyKey);
      const parsedDuty = dutyData ? (typeof dutyData === 'string' ? JSON.parse(dutyData) : dutyData) : null;

      const onBreak = Boolean(parsedDuty?.onBreak);
      if (onBreak) continue;

      const isDutyOn = parsedDuty ? parsedDuty.duty === 'ON' : false;
      const isOnline = Boolean(picker.IsOnline);
      if (parsedDuty && parsedDuty.duty !== 'ON') continue;
      if (!isDutyOn && !isOnline) continue;

      let staff = await prisma.staff.findFirst({
        where: { UserID: picker.UserID }
      });

      if (!staff) {
        staff = await prisma.staff.create({
          data: {
            UserID: picker.UserID,
            StoreID: storeId || 1,
            RoleID: 4,
            Status: 'ACTIVE'
          }
        });
      }

      const activePickList = await prisma.pickLists.findFirst({
        where: {
          StaffID: staff.StaffID,
          Status: { in: ['ASSIGNED', 'PICKING', 'PACKING'] }
        }
      });

      if (!activePickList) {
        availablePickers.push({
          user: picker,
          staff,
          isDutyOn: isDutyOn ? 1 : 0,
          lastActiveMs: picker.LastActiveAt ? new Date(picker.LastActiveAt).getTime() : 0
        });
      }
    }

    if (!availablePickers.length) {
      return { assigned: 0, message: 'No free pickers available right now' };
    }

    // Prefer Duty ON pickers first, then most recently logged-in / completed order
    availablePickers.sort((a, b) =>
      (b.isDutyOn - a.isDutyOn) ||
      (b.lastActiveMs - a.lastActiveMs) ||
      (a.user.UserID - b.user.UserID)
    );

    // 3. Find pending orders needing picking
    const pendingOrders = await prisma.orders.findMany({
      where: {
        Status: { in: ['CONFIRMED', 'PAID', 'PLACED', 'PENDING_PICK'] }
      },
      orderBy: { OrderID: 'asc' },
      take: Math.max(availablePickers.length * 3, 10)
    });

    let assignedCount = 0;
    const usedPickerIds = new Set();

    for (const order of pendingOrders) {
      let chosenCandidate = null;
      for (const candidate of availablePickers) {
        if (usedPickerIds.has(candidate.user.UserID)) continue;
        const rejectedFlag = await cache.get(`wms:rejected_order:${candidate.user.UserID}:${order.OrderID}`);
        if (rejectedFlag) continue;
        chosenCandidate = candidate;
        break;
      }
      if (!chosenCandidate) continue;

      usedPickerIds.add(chosenCandidate.user.UserID);
      const { user: pickerUser, staff: pickerStaff } = chosenCandidate;

      let pickList = await prisma.pickLists.findFirst({
        where: { OrderID: order.OrderID }
      });

      if (!pickList) {
        pickList = await prisma.pickLists.create({
          data: {
            OrderID: order.OrderID,
            StoreID: order.StoreID || pickerStaff.StoreID || 1,
            StaffID: pickerStaff.StaffID,
            Status: 'ASSIGNED',
            CreatedAt: new Date()
          }
        });

        const orderItems = await prisma.orderItems.findMany({
          where: { OrderID: order.OrderID }
        });

        for (const item of orderItems) {
          const resolvedShelf = await resolveStockShelfForVariant(item.VariantID, 1);

          await prisma.pickListItems.create({
            data: {
              PickListID: pickList.PickListID,
              VariantID: item.VariantID,
              ShelfID: resolvedShelf.shelfId,
              QtyToPick: item.Qty || 1,
              QtyPicked: 0,
              BinScanned: false,
              Status: 'PENDING'
            }
          });
        }
      } else {
        pickList = await prisma.pickLists.update({
          where: { PickListID: pickList.PickListID },
          data: {
            StaffID: pickerStaff.StaffID,
            Status: 'ASSIGNED',
            DispatchBinCode: null
          }
        });
      }

      await prisma.orders.update({
        where: { OrderID: order.OrderID },
        data: {
          Status: 'PICKING',
          PickerStaffID: pickerStaff.StaffID,
          PickerUserID: pickerUser.UserID,
          AssignmentMode: 'AUTO',
          AssignedAt: new Date()
        }
      });

      await prisma.orderStatusHistory.create({
        data: {
          OrderID: order.OrderID,
          Status: 'PICKING',
          Location: `Store #${order.StoreID || 1}`,
          Comment: `Auto-assigned to free picker ${pickerUser.UserNameFirst}`,
          Timestamp: new Date()
        }
      });

      await cache.set(`wms:active_pick:${pickerUser.UserID}`, {
        pickListId: pickList.PickListID,
        orderId: order.OrderID,
        assignedAt: new Date().toISOString()
      }, 7200);

      emitToUser(pickerUser.UserID, 'order:assigned', {
        pickListId: pickList.PickListID,
        orderId: order.OrderID,
        orderNo: `ALIF-${String(order.OrderID).padStart(5, '0')}`,
        message: `New Consumer Order #ALIF-${String(order.OrderID).padStart(5, '0')} arrived! Accept or Reject.`
      });

      emitToRole('manager', 'wms:task_allocated', {
        taskType: 'PICKING',
        orderId: order.OrderID,
        pickListId: pickList.PickListID,
        pickerName: `${pickerUser.UserNameFirst} ${pickerUser.UserNameLast || ''}`.trim(),
        pickerId: pickerUser.UserID
      });

      await logAudit({
        userId: pickerUser.UserID,
        action: 'AUTO_ASSIGN_ORDER',
        tableName: 'PickLists',
        recordId: pickList.PickListID,
        details: { orderId: order.OrderID, staffId: pickerStaff.StaffID }
      });

      await emitWarehouseEvent('wms.picking.assigned', {
        orderId: order.OrderID,
        pickListId: pickList.PickListID,
        pickerId: pickerUser.UserID,
        summary: `Order #${order.OrderID} auto-assigned to ${pickerUser.UserNameFirst}`
      });

      await publishOrderStatusEvent({
        orderId: order.OrderID,
        stage: 'PICKING',
        stageIndex: 1,
        statusLabel: 'Picker Assigned',
        countdownSeconds: 480,
        note: `Auto-assigned to picker ${pickerUser.UserNameFirst}`
      });

      assignedCount++;
    }

    return { assigned: assignedCount, message: `Assigned ${assignedCount} order(s)` };
  } catch (err) {
    console.error('❌ Auto assignment error:', err.message);
    return { assigned: 0, error: err.message };
  }
}

/**
 * Auto-assign a free rider once an order is placed in the dispatch bin (BIN_PLACED).
 */
async function autoAssignRiderForBinPlacedOrder(orderId) {
  try {
    const order = await prisma.orders.findUnique({ where: { OrderID: Number(orderId) } });
    if (!order) return { assigned: false, message: 'Order not found' };
    if (order.RiderID) return { assigned: true, alreadyAssigned: true, riderId: order.RiderID };

    const storeId = order.StoreID || 1;
    const riderUsers = await prisma.users.findMany({
      where: { IsActive: true, Role: { in: ['rider', 'Rider', 'RIDER'] } }
    });
    for (const ru of riderUsers) {
      const existing = await prisma.riders.findFirst({ where: { UserID: ru.UserID } });
      if (!existing) {
        await prisma.riders.create({
          data: {
            UserID: ru.UserID,
            StoreID: storeId,
            VehicleType: 'Two-Wheeler',
            Status: 'ACTIVE',
            Rating: 4.9,
            IsActive: true
          }
        });
      }
    }

    const allRiders = await prisma.riders.findMany({
      where: { IsActive: true },
      orderBy: { RiderID: 'asc' }
    });
    if (!allRiders.length) return { assigned: false, message: 'No active riders available' };

    const activeOrders = await prisma.orders.findMany({
      where: {
        RiderID: { not: null },
        Status: { in: ['ASSIGNED', 'ACCEPTED', 'ARRIVED_AT_STORE', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'ON_THE_WAY', 'ARRIVED_AT_CUSTOMER'] }
      },
      select: { RiderID: true }
    });
    const loadByRider = {};
    for (const o of activeOrders) {
      if (o.RiderID) loadByRider[o.RiderID] = (loadByRider[o.RiderID] || 0) + 1;
    }

    const uIds = allRiders.map((r) => r.UserID).filter(Boolean);
    const users = uIds.length ? await prisma.users.findMany({ where: { UserID: { in: uIds } } }) : [];
    const userMap = new Map(users.map((u) => [u.UserID, u]));

    const candidates = [];
    for (const r of allRiders) {
      const u = userMap.get(r.UserID);
      let isDutyOnline = false;
      try {
        const duty = await cache.get(`rider_duty:${r.RiderID}`);
        isDutyOnline = duty === 'ONLINE';
      } catch (e) {}
      const load = loadByRider[r.RiderID] || 0;
      const isFree = load === 0 ? 1 : 0;
      const isOnline = (isDutyOnline || (u && u.IsOnline)) ? 1 : 0;
      candidates.push({ rider: r, user: u, load, isFree, isOnline });
    }

    candidates.sort((a, b) =>
      (b.isOnline - a.isOnline) ||
      (b.isFree - a.isFree) ||
      (a.load - b.load) ||
      (a.rider.RiderID - b.rider.RiderID)
    );

    const best = candidates[0];
    if (!best) return { assigned: false, message: 'No free riders available' };

    const riderName = best.user ? `${best.user.UserNameFirst} ${best.user.UserNameLast || ''}`.trim() : `Rider #${best.rider.RiderID}`;

    await prisma.orders.update({
      where: { OrderID: order.OrderID },
      data: {
        RiderID: best.rider.RiderID,
        RiderUserID: best.rider.UserID,
        AssignedAt: new Date(),
        Status: 'ASSIGNED'
      }
    });

    await prisma.orderStatusHistory.create({
      data: {
        OrderID: order.OrderID,
        Status: 'ASSIGNED',
        Location: order.DispatchBinID || `Store #${storeId}`,
        Comment: `Bin placed complete — auto-assigned to free Rider ${riderName}`,
        Timestamp: new Date()
      }
    });

    await publishOrderStatusEvent({
      orderId: order.OrderID,
      stage: 'ASSIGNED',
      stageIndex: 1,
      statusLabel: 'Rider Assigned — Heading to Bin',
      dispatchBinId: order.DispatchBinID || null,
      countdownSeconds: 360,
      note: `Auto-assigned to Rider ${riderName}`
    });

    notifyRiderApp(best.rider.RiderID, {
      event: 'order:new_assigned',
      orderId: order.OrderID,
      dispatchBinId: order.DispatchBinID,
      message: `New Order #ALIF-${String(order.OrderID).padStart(5, '0')} ready at ${order.DispatchBinID || 'Dispatch Bin'}!`
    }).catch(() => {});

    return {
      assigned: true,
      riderId: best.rider.RiderID,
      riderName
    };
  } catch (err) {
    console.error('❌ Rider auto-assign error:', err.message);
    return { assigned: false, error: err.message };
  }
}

module.exports = {
  triggerAutoAssignment,
  autoAssignRiderForBinPlacedOrder,
  notifyRiderApp,
  resolveStockShelfForVariant,
  findDispatchStoreBins
};
