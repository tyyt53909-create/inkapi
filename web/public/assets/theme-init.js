(function () {
  var root = document.documentElement;
  try {
    var rawPref = localStorage.getItem('flash-studio-theme');
    var pref =
      rawPref === 'dark' || rawPref === 'system' || rawPref === 'light'
        ? rawPref
        : 'light';
    var resolved =
      pref === 'dark'
        ? 'dark'
        : pref === 'system' &&
            window.matchMedia &&
            window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    root.dataset.theme = resolved;
    root.dataset.themePreference = pref;
    root.style.colorScheme = resolved;
  } catch (e) {
    root.dataset.theme = 'light';
    root.style.colorScheme = 'light';
  }

  try {
    var rawStyle = localStorage.getItem('flash-studio-ui-style');
    var uiStyle =
      rawStyle === 'swiss' ||
      rawStyle === 'neumorphic' ||
      rawStyle === 'cyber'
        ? rawStyle
        : 'editorial';
    root.dataset.uiStyle = uiStyle;
  } catch (e) {
    root.dataset.uiStyle = 'editorial';
  }

  try {
    var paletteCss = localStorage.getItem('flash-studio-ui-palettes-css-v1');
    if (paletteCss && document.head) {
      var styleEl = document.getElementById('flash-studio-custom-palette');
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'flash-studio-custom-palette';
        document.head.appendChild(styleEl);
      }
      styleEl.textContent = paletteCss;
    }
  } catch (e) {
    // Ignore custom palette restore errors.
  }

  try {
    var rawLang = localStorage.getItem('flash-studio-lang');
    var lowered = typeof rawLang === 'string' ? rawLang.trim().toLowerCase() : '';
    var isEn = lowered === 'en' || lowered.indexOf('en-') === 0;
    root.setAttribute('lang', isEn ? 'en' : 'zh-CN');
    root.dataset.lang = isEn ? 'en' : 'zh';
  } catch (e) {
    root.setAttribute('lang', 'zh-CN');
    root.dataset.lang = 'zh';
  }
})();
