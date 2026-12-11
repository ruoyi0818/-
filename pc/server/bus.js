/* ============================== 站内事件总线 ==============================
 * 之前后端各模块之间没有统一的事件通道：
 *   - 铺路记录能广播（features.setBroadcast）
 *   - 但告警引擎触发、周报生成、数据获取入库这些「用户该知道的事」都闷在后台，
 *     前端完全没感知 —— 用户只能自己刷新页面才发现数据变了。
 *
 * 这里提供一个极简的发布/订阅：
 *   bus.publish({ type: 'alert', ... })   任何模块都能发
 *   server.js 订阅它，转成 WebSocket 广播给所有网页端
 *
 * 故意不做成完整的事件溯源 —— 这个项目只需要「现在发生了这件事，通知一下」。
 */
const subscribers = [];

/** 订阅事件。fn 收到事件对象，抛异常不影响别人 */
function subscribe(fn) {
  if (typeof fn !== 'function') return () => {};
  subscribers.push(fn);
  return function unsubscribe() {
    const i = subscribers.indexOf(fn);
    if (i >= 0) subscribers.splice(i, 1);
  };
}

/** 发布事件。任何订阅者抛错都会被吞掉 —— 通知失败不该拖垮业务逻辑 */
function publish(event) {
  if (!event || !event.type) return;
  const snapshot = subscribers.slice();
  for (const fn of snapshot) {
    try { fn(event); }
    catch (e) { console.warn('[bus] 订阅者处理事件失败:', event.type, e && e.message); }
  }
}

module.exports = { subscribe, publish };
