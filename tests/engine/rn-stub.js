module.exports = new Proxy({}, { get: () => () => { throw new Error("RN stub"); } });
