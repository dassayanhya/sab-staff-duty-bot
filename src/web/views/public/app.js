'use strict';

function formatSecs(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map((v) => String(v).padStart(2, '0')).join(':');
}

// Tick ONLY shifts whose timer_state === 'counting'
const liveTimerNodes = document.querySelectorAll('[data-live-seconds]');
if (liveTimerNodes.length > 0) {
  setInterval(() => {
    liveTimerNodes.forEach((node) => {
      if (node.dataset.timerState !== 'counting') return;
      const next = (Number(node.dataset.liveSeconds) || 0) + 1;
      node.dataset.liveSeconds = String(next);
      node.textContent = formatSecs(next);
    });
  }, 1000);
}

// Slide-Over Audit Drawer
const drawer = document.getElementById('auditDrawer');
const backdrop = document.getElementById('drawerBackdrop');
const drawerTitle = document.getElementById('drawerTitle');
const drawerBody = document.getElementById('drawerBody');
const drawerClose = document.getElementById('drawerClose');

function openAuditDrawer(title, templateId) {
  if (!drawer || !backdrop || !drawerBody) return;
  const tpl = document.getElementById(templateId);
  if (!tpl) return;
  if (drawerTitle) drawerTitle.textContent = title;
  drawerBody.innerHTML = tpl.innerHTML;
  drawer.classList.add('open');
  backdrop.classList.add('open');
}

function closeAuditDrawer() {
  if (!drawer || !backdrop) return;
  drawer.classList.remove('open');
  backdrop.classList.remove('open');
}

document.querySelectorAll('[data-open-audit]').forEach((btn) => {
  btn.addEventListener('click', () => {
    openAuditDrawer(
      btn.dataset.auditTitle || 'Audit Timeline',
      btn.dataset.openAudit
    );
  });
});

if (drawerClose) drawerClose.addEventListener('click', closeAuditDrawer);
if (backdrop) backdrop.addEventListener('click', closeAuditDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeAuditDrawer();
});

// Review Queue Approve / Penalize actions
document.querySelectorAll('[data-review-action]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const shiftId = btn.dataset.shiftId;
    const action = btn.dataset.reviewAction;
    if (!shiftId || !action) return;

    btn.disabled = true;
    try {
      const res = await fetch(`/api/review/${shiftId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ action }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        alert(data.error || 'Failed to update review status.');
        btn.disabled = false;
        return;
      }

      window.location.reload();
    } catch {
      alert('Network error while updating review status.');
      btn.disabled = false;
    }
  });
});

// One-click copy ID buttons
document.querySelectorAll('[data-copy-text]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const text = btn.dataset.copyText || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const original = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => {
        btn.textContent = original;
      }, 1400);
    } catch {
      alert('Failed to copy to clipboard.');
    }
  });
});

// Auto-refresh Overview & Live Duty every 15s when visible
if (document.body.dataset.page === 'overview' || document.body.dataset.page === 'live') {
  setInterval(() => {
    if (!document.hidden) {
      window.location.reload();
    }
  }, 15000);
}
