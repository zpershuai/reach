// Chrome isolated world, top document only. No messages from page scripts.
(() => {
  const login = "https://login.example.test/";
  const action = login + "session";
  const focused = () => window === top && document.hasFocus() && !document.hidden;
  const controlled = () => Boolean(navigator.serviceWorker?.controller);
  if (window !== top || controlled()) return;
  if (location.href === action) {
    if (focused() && document.querySelectorAll('meta[name="reach-login"][content="authenticated"]').length === 1)
      chrome.runtime.sendMessage("authenticated");
    else chrome.runtime.sendMessage("failure");
    return;
  }
  if (location.href !== login) return;

  function visible(field) {
    if (!field.getClientRects().length) return false;
    for (let node = field; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (
        style.visibility !== "visible" ||
        style.display === "none" ||
        style.opacity === "0" ||
        node.hidden ||
        node.inert
      )
        return false;
    }
    return true;
  }
  function hasShadowTree(node) {
    if (node.shadowRoot) return true;
    // Query closed author roots too, excluding built-in control internals.
    return !node.matches("input,textarea,select,button") && Boolean(chrome.dom?.openOrClosedShadowRoot(node));
  }
  function identify() {
    if (
      controlled() ||
      [...document.querySelectorAll("*")].some(hasShadowTree) ||
      location.href !== login ||
      document.forms.length !== 1 ||
      document.querySelector("iframe,frame,base") ||
      document.querySelectorAll('input[type="password"]').length !== 1
    )
      return;
    const form = document.forms[0];
    const password = form.querySelector('input[name="password"][type="password"]');
    if (
      !password ||
      password.form !== form ||
      form.id !== "reach-login" ||
      form.method !== "post" ||
      form.action !== action ||
      form.target ||
      form.enctype !== "application/x-www-form-urlencoded" ||
      form.elements.length !== 1 ||
      password.disabled ||
      password.readOnly ||
      password.autocomplete !== "off" ||
      !visible(password)
    )
      return;
    return { form, password };
  }
  const initial = identify();
  if (!initial) return;
  let port,
    stopped = false;
  function detach() {
    const previous = port;
    port = undefined;
    previous?.disconnect();
  }
  function stop() {
    stopped = true;
    observer.disconnect();
    detach();
  }
  function matches() {
    const current = identify();
    return current?.form === initial.form && current.password === initial.password;
  }
  function sync() {
    if (stopped) return;
    if (!matches()) return stop();
    if (!focused()) return detach();
    if (port) return;
    const channel = chrome.runtime.connect({ name: "reach-login" });
    port = channel;
    channel.onDisconnect.addListener(() => {
      if (port === channel) {
        port = undefined;
        setTimeout(sync, 1500);
      }
    });
    channel.onMessage.addListener((value) => {
      if (stopped || channel !== port) return;
      if (!focused() || !matches() || typeof value !== "string" || !value) {
        channel.postMessage("failure");
        return stop();
      }
      stopped = true;
      observer.disconnect();
      const { form, password } = initial;
      try {
        password.value = value;
        HTMLFormElement.prototype.submit.call(form);
      } catch {
        channel.postMessage("failure");
      } finally {
        password.value = "";
      }
    });
  }
  const observer = new MutationObserver(sync);
  observer.observe(document, { childList: true, subtree: true, attributes: true });
  for (const event of ["pagehide", "hashchange", "popstate"]) window.addEventListener(event, stop);
  navigator.serviceWorker?.addEventListener("controllerchange", stop);
  window.addEventListener("blur", detach);
  window.addEventListener("focus", sync);
  document.addEventListener("visibilitychange", sync);
  sync();
})();
