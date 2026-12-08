/* #812: passkeys can never work inside the proxy. The pane realm's real
   origin is the engine origin, so a ceremony for rpId "x.com" is refused
   by the browser with SecurityError (even in conditional mode, at once).
   The jetfuel Input2.Passkey component treats SecurityError as a hard
   failure: it opens its popup bridge (which fails for the same reason)
   and then fires onError, which bounces the login form back to the
   start. NotAllowedError is what a person who dismisses the passkey
   prompt produces, the most exercised path in the component, and it
   falls through to the password step. So only that error type is
   swapped, and only for publicKey requests that already failed. A
   request that would succeed is never touched.
   shortcut: Function.prototype.toString on the wrapped method reads
   "function () { [native code] }" (callable proxy), not "function get()
   ..."; fix with the fingerprint script's toString table if a probe
   ever checks it. */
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
