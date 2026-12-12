
(function () {
  try {
    var proto = Object.getPrototypeOf(navigator.credentials);
    ["get", "create"].forEach(function (name) {
      var d = Object.getOwnPropertyDescriptor(proto, name);
      if (!d || typeof d.value !== "function") return;
      d.value = new Proxy(d.value, {
        apply: function (target, self, args) {
          var out = Reflect.apply(target, self, args);
          if (!(args[0] && args[0].publicKey) || !out || typeof out.then !== "function") return out;
          return out.then(undefined, function (err) {
            if (err && err.name === "SecurityError") {
              throw new DOMException("The operation either timed out or was not allowed.", "NotAllowedError");
            }
            throw err;
          });
        },
      });
      Object.defineProperty(proto, name, d);
    });
  } catch (e) {}
})();
