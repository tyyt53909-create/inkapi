(function () {
  var THEME_KEY = "flash-studio-theme";
  var LANG_KEY = "flash-studio-lang";
  var root = document.documentElement;

  function applyTheme(resolved, pref) {
    if (root.dataset) {
      root.dataset.theme = resolved;
      root.dataset.themePreference = pref;
    }
    if (typeof root.setAttribute === "function") {
      root.setAttribute("data-theme", resolved);
      root.setAttribute("data-theme-preference", pref);
    }
    if (root.style) {
      root.style.colorScheme = resolved;
    }
  }

  function resolveSystemTheme() {
    return window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  try {
    var savedTheme = window.localStorage.getItem(THEME_KEY);
    // 销售落地页默认暖纸浅色；只有访客明确选择过 "system" 才跟随系统深浅色
    var pref =
      savedTheme === "dark" || savedTheme === "light" || savedTheme === "system"
        ? savedTheme
        : "light";
    var resolved =
      pref === "dark"
        ? "dark"
        : pref === "light"
          ? "light"
          : resolveSystemTheme();
    applyTheme(resolved, pref);
  } catch (_) {
    applyTheme(resolveSystemTheme(), "system");
  }

  try {
    var savedLang = window.localStorage.getItem(LANG_KEY);
    var normalized = typeof savedLang === "string" ? savedLang.trim().toLowerCase() : "";
    if (normalized === "en" || normalized.indexOf("en-") === 0) {
      root.setAttribute("lang", "en");
      root.setAttribute("data-lang", "en");
      if (root.dataset) {
        root.dataset.lang = "en";
      }
    } else if (normalized === "zh" || normalized.indexOf("zh-") === 0) {
      root.setAttribute("lang", "zh-CN");
      root.setAttribute("data-lang", "zh");
      if (root.dataset) {
        root.dataset.lang = "zh";
      }
    } else {
      root.setAttribute("lang", "zh-CN");
      root.setAttribute("data-lang", "zh");
      if (root.dataset) {
        root.dataset.lang = "zh";
      }
    }
  } catch (_) {
    root.setAttribute("lang", "zh-CN");
    root.setAttribute("data-lang", "zh");
    if (root.dataset) {
      root.dataset.lang = "zh";
    }
  }
})();
