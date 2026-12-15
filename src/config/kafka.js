const { Kafka } = require('kafkajs');
const EventEmitter = require('events');

class WarehouseEventBus extends EventEmitter {}
const eventBus = new WarehouseEventBus();

let producer = null;
let kafkaConnected = false;
const shouldConnectKafka = Boolean(process.env.KAFKA_BROKERS || process.env.KAFKA_ENABLED === 'true');

if (shouldConnectKafka) {
  try {
    const kafka = new Kafka({
      clientId: 'wms-service',
      brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(',').map((s) => s.trim()).filter(Boolean),
      retry: { initialRetryTime: 500, retries: 5 }
    });
    producer = kafka.producer();
    producer.connect().then(() => {
      kafkaConnected = true;
      console.log('✅ WMS Kafka Producer connected.');
    }).catch((err) => {
      kafkaConnected = false;
      console.warn('⚠️ Kafka connection failed, falling back to local/HTTP bus:', err.message);
      producer = null;
    });
  } catch (err) {
    console.warn('⚠️ Kafka initialization error:', err.message);
  }
}

async function forwardToAlifShop(payload) {
  const urls = [
    process.env.ALIF_SHOP_URL ? `${process.env.ALIF_SHOP_URL}/api/internal/kafka-status` : null,
    'http://alif-shop:3003/api/internal/kafka-status',
    'http://localhost:3003/api/internal/kafka-status'
  ].filter(Boolean);
  for (const url of urls) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 1000);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(t);
      if (res.ok) return true;
    } catch (e) {}
  }
  return false;
}

/**
 * Emit warehouse event (Kafka topic + internal event bus)
 */
async function emitWarehouseEvent(topic, payload) {
  const event = {
    topic,
    timestamp: new Date().toISOString(),
    payload
  };

  eventBus.emit(topic, event);
  eventBus.emit('*', event);

  if (producer && kafkaConnected) {
    try {
      await producer.send({
        topic,
        messages: [{ value: JSON.stringify(event) }]
      });
    } catch (err) {
      console.warn(`⚠️ Kafka send error on topic ${topic}:`, err.message);
    }
  } else if (process.env.NODE_ENV !== 'test') {
    console.log(`📡 [WMS-EVENT] [${topic}]:`, payload.action || topic, payload.summary || '');
  }
}

/**
 * Publish standardized order lifecycle event to Kafka 'order-status-events' (consumed by Alif-Shop).
 */
async function publishOrderStatusEvent(event) {
  const payload = {
    ...event,
    timestamp: event.timestamp || new Date().toISOString()
  };

  let sentToKafka = false;
  if (producer && kafkaConnected) {
    try {
      await producer.send({
        topic: 'order-status-events',
        messages: [{ key: String(payload.orderId), value: JSON.stringify(payload) }]
      });
      sentToKafka = true;
    } catch (err) {
      console.warn('⚠️ Kafka order-status-events error:', err.message);
    }
  }

  if (!sentToKafka) {
    forwardToAlifShop(payload).catch(() => {});
  }
  return sentToKafka;
}

module.exports = { emitWarehouseEvent, publishOrderStatusEvent, eventBus };
