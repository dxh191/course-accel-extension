const rateEl = document.getElementById('rate');
const slider = document.getElementById('slider');
const lockEl = document.getElementById('lock');
const autoNextEl = document.getElementById('autoNext');
const guardPopupEl = document.getElementById('guardPopup');

function setRate(r) {
  r = Math.min(16, Math.max(0.25, Math.round(r * 100) / 100));
  chrome.storage.local.set({ rate: r });
  rateEl.textContent = r.toFixed(2);
  slider.value = r;
}
function setLock(v) {
  chrome.storage.local.set({ locked: v });
}

chrome.storage.local.get(['rate', 'locked', 'autoNext', 'guardPopup'], (s) => {
  const r = typeof s.rate === 'number' ? s.rate : 1;
  rateEl.textContent = r.toFixed(2);
  slider.value = r;
  lockEl.checked = s.locked !== false;
  autoNextEl.checked = s.autoNext !== false;
  guardPopupEl.checked = s.guardPopup !== false;
});

slider.addEventListener('input', () => setRate(parseFloat(slider.value)));
document.querySelectorAll('.presets button').forEach((b) => {
  b.addEventListener('click', () => setRate(parseFloat(b.dataset.r)));
});
lockEl.addEventListener('change', () => setLock(lockEl.checked));
autoNextEl.addEventListener('change', () => chrome.storage.local.set({ autoNext: autoNextEl.checked }));
guardPopupEl.addEventListener('change', () => chrome.storage.local.set({ guardPopup: guardPopupEl.checked }));
