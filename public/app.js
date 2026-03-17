const addForm = document.getElementById('add-form');
const barcodeInput = document.getElementById('barcode-input');
const ordersList = document.getElementById('orders-list');
const ordersCount = document.getElementById('orders-count');
const statusLine = document.getElementById('status-line');
const notificationsBtn = document.getElementById('notifications-btn');
const refreshBtn = document.getElementById('refresh-btn');
const template = document.getElementById('order-template');

let notificationsEnabled = localStorage.getItem('notificationsEnabled') === '1';

function setStatus(message, isGood = true) {
  statusLine.textContent = message;
  statusLine.style.color = isGood ? 'var(--success)' : 'var(--danger)';
}

function formatDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return d.toLocaleString('ar-EG');
}

async function requestNotifications() {
  if (!('Notification' in window)) {
    setStatus('المتصفح لا يدعم الإشعارات.', false);
    return;
  }

  const permission = await Notification.requestPermission();
  if (permission === 'granted') {
    notificationsEnabled = true;
    localStorage.setItem('notificationsEnabled', '1');
    setStatus('تم تفعيل الإشعارات بنجاح.');
  } else {
    notificationsEnabled = false;
    localStorage.setItem('notificationsEnabled', '0');
    setStatus('لم يتم السماح بالإشعارات.', false);
  }

  updateNotificationBtn();
}

function notifyShipmentUpdate(payload) {
  if (!notificationsEnabled || Notification.permission !== 'granted') return;

  const mainStatus = payload.current?.mainStatus || 'تم تحديث الشحنة';
  const itemStatus = payload.current?.itemStatus || '';

  new Notification(`تحديث شحنة: ${payload.barcode}`, {
    body: `${mainStatus}${itemStatus ? `\n${itemStatus}` : ''}`
  });
}

function updateNotificationBtn() {
  notificationsBtn.textContent = notificationsEnabled ? 'الإشعارات: مفعلة' : 'تفعيل الإشعارات';
}

function renderOrders(orders) {
  ordersCount.textContent = orders.length;
  ordersList.innerHTML = '';

  if (!orders.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'لا يوجد شحنات حالياً. أضف أول باركود للمتابعة.';
    ordersList.appendChild(empty);
    return;
  }

  orders.forEach((order) => {
    const node = template.content.cloneNode(true);
    node.querySelector('.barcode').textContent = order.barcode;
    node.querySelector('.meta').textContent = `تمت الإضافة: ${formatDate(order.createdAt)}`;
    node.querySelector('.step').textContent = order.currentStepLabel || '-';
    node.querySelector('.main-status').textContent = order.latestMainStatus || '-';
    node.querySelector('.item-status').textContent = order.latestItemStatus || '-';
    node.querySelector('.location').textContent = `${order.latestCountry || ''} ${order.latestCity || ''} ${order.latestLocation || ''}`.trim() || '-';
    node.querySelector('.checked').textContent = formatDate(order.lastCheckedAt);

    node.querySelector('.delete-btn').addEventListener('click', async () => {
      if (!confirm(`متأكد من حذف ${order.barcode}؟`)) return;
      const res = await fetch(`/api/orders/${order.barcode}`, { method: 'DELETE' });
      if (res.ok) {
        setStatus(`تم حذف ${order.barcode}`);
        await loadOrders();
      } else {
        const data = await res.json();
        setStatus(data.message || 'فشل الحذف', false);
      }
    });

    ordersList.appendChild(node);
  });
}

async function loadOrders() {
  const res = await fetch('/api/orders');
  const data = await res.json();
  renderOrders(data.orders || []);
}

addForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const barcode = barcodeInput.value.trim().toUpperCase();

  if (!barcode) return;

  const res = await fetch('/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ barcode })
  });

  const data = await res.json();

  if (!res.ok) {
    setStatus(data.message || 'تعذر إضافة الشحنة', false);
    return;
  }

  barcodeInput.value = '';
  setStatus(`تمت إضافة ${barcode} بنجاح.`);
  await loadOrders();
});

notificationsBtn.addEventListener('click', requestNotifications);

refreshBtn.addEventListener('click', async () => {
  setStatus('جاري التحديث...');
  await loadOrders();
  setStatus('تم التحديث.');
});

function connectEvents() {
  const source = new EventSource('/api/events');

  source.addEventListener('shipment-updated', async (event) => {
    const payload = JSON.parse(event.data);
    notifyShipmentUpdate(payload);
    setStatus(`تحديث جديد على ${payload.barcode}`);
    await loadOrders();
  });

  source.onerror = () => {
    setStatus('انقطاع اتصال التحديث الفوري، سيتم إعادة المحاولة...', false);
  };
}

async function boot() {
  updateNotificationBtn();
  await loadOrders();
  connectEvents();
  setInterval(loadOrders, 60_000);
  setStatus('جاهز للمتابعة.');
}

boot();
