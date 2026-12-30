// Classic, parser-blocking script: runs under script-src self, before CSS/body.
// No dependency on the app, network state, pairing or task data.
(() => {
  const themeKey = "0x2f.theme";
  const sizeKey = "0x2f.textSize";
  const themes = ["light", "dark", "system"];
  const textSizes = Object.freeze(["small", "medium", "large"]);
  const media = window.matchMedia("(prefers-color-scheme: dark)");

  function read(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, value); } catch { /* session-only preference */ }
  }

  const storedTheme = read(themeKey);
  const storedSize = read(sizeKey);
  let preference = themes.includes(storedTheme) ? storedTheme : "system";
  let textSize = textSizes.includes(storedSize) ? storedSize : "medium";

  function apply() {
    const root = document.documentElement;
    const sizeChanged = root.dataset.textSize !== textSize;
    root.dataset.theme = preference === "system" ? (media.matches ? "dark" : "light") : preference;
    root.dataset.textSize = textSize;
    for (const control of document.querySelectorAll("[data-theme-option]")) {
      control.setAttribute("aria-pressed", String(control.dataset.themeOption === preference));
    }
    for (const control of document.querySelectorAll("[data-text-size-control]")) {
      if (control.value !== textSize) control.value = textSize;
    }
    if (sizeChanged) document.dispatchEvent(new Event("work-text-size"));
  }

  function setPreference(value) {
    if (!themes.includes(value)) return;
    preference = value;
    save(themeKey, value);
    apply();
  }
  function setTextSize(value) {
    if (!textSizes.includes(value)) return;
    textSize = value;
    save(sizeKey, value);
    apply();
  }
  const colors = {"#f6f8fa": "paper", "#2f2f2f": "ink", "#37424c": "soft", "#5c6771": "muted", "#dbe2e7": "rule", "#c6cfd6": "unobserved", "#2f5fa8": "accent", "#b8532a": "fail", "#e9eefb": "attention", "#eef2f6": "selected", "#b3bcc4": "frozen-fill", "#3d454c": "live-track"};
  function cssValue(value) {
    return String(value).replace(/#[0-9a-f]{3,8}\b/gi, color => {
      const token = colors[color.toLowerCase()];
      return token ? `var(--${token}, ${color})` : color;
    }).replaceAll("rgba(47,95,168,.32)", "var(--attention-rule, rgba(47,95,168,.32))");
  }
  window.workTheme = Object.freeze({
    get preference() { return preference; }, setPreference, cssValue,
    get textSize() { return textSize; }, textSizes, setTextSize
  });
  apply();
  media.addEventListener("change", () => { if (preference === "system") apply(); });
  window.addEventListener("storage", event => {
    if (event.key === null) {
      preference = "system";
      textSize = "medium";
    } else if (event.key === themeKey) {
      preference = themes.includes(event.newValue) ? event.newValue : "system";
    } else if (event.key === sizeKey) {
      textSize = textSizes.includes(event.newValue) ? event.newValue : "medium";
    } else return;
    apply();
  });
  document.addEventListener("DOMContentLoaded", apply);
  document.addEventListener("change", event => {
    if (event.target.matches("[data-text-size-control]")) setTextSize(event.target.value);
  });
  document.addEventListener("click", event => {
    const option = event.target.closest("[data-theme-option]");
    if (option) setPreference(option.dataset.themeOption);
  });
})();
