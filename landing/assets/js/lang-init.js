(function () {
  var root = document.documentElement;
  var lang = 'zh';
  try {
    var saved = localStorage.getItem('fs-landing-lang');
    if (saved === 'en' || saved === 'zh') {
      lang = saved;
    } else if ((navigator.language || '').toLowerCase().indexOf('zh') !== 0) {
      lang = 'en';
    }
  } catch (_) {}
  root.setAttribute('data-lang', lang);
  root.setAttribute('lang', lang === 'en' ? 'en' : 'zh-CN');
  root.classList.add('js');
})();
