// Match the real worker lifecycle. Clearing the timer alone does not cancel a
// Firestore transaction that has already started (including SDK retries).
module.exports = function authorizationMonitor(authorize, requestStop) {
  let pending;
  let closed = false;
  return {
    tick() {
      if (closed || pending) return;
      pending = Promise.resolve()
        .then(authorize)
        .catch(requestStop)
        .finally(() => {
          pending = undefined;
        });
    },
    async drain() {
      closed = true;
      await pending;
    },
  };
};
