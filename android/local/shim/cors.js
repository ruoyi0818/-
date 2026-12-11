// cors.js — 浏览器版 cors（同源直调，不需要任何头）
module.exports = function cors() {
  return function corsMiddleware(req, res, next) { next(); };
};
module.exports.default = module.exports;
