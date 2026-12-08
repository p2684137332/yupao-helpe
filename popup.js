document.addEventListener('DOMContentLoaded', () => {
  const totalEl = document.getElementById('total-count');
  const kwInput = document.getElementById('kw-input');
  const goSearchBtn = document.getElementById('go-search-btn');
  const goListBtn = document.getElementById('go-list-btn');

  chrome.storage.local.get(['yp_applied_map'], (res) => {
    const map = res.yp_applied_map || {};
    totalEl.textContent = String(Object.keys(map).length);
  });

  goSearchBtn.addEventListener('click', () => {
    const kw = (kwInput.value || '').trim();
    const url = kw
      ? `https://www.yupao.com/topic/c0/?keywords=${encodeURIComponent(kw)}`
      : 'https://www.yupao.com/';
    chrome.runtime.sendMessage({ type: 'OPEN_YUPAO_TAB', url });
    window.close();
  });

  goListBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({
      type: 'OPEN_YUPAO_TAB',
      url: 'https://www.yupao.com/'
    });
    window.close();
  });
});
