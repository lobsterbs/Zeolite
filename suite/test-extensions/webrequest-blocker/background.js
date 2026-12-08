
browser.webRequest.onBeforeRequest.addListener(
  function (details) {
    if (details.url.indexOf("doubleclick.net") !== -1) {
      return { cancel: true };
    }
  },
  { urls: ["<all_urls>"] },
);
