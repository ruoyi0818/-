/* ==========================================================================
   战斗模拟器 · OCR 通道
   --------------------------------------------------------------------------
   优先走同源后端代理（/api/platform/ocr/recognize）：与主站同一套链路，
   后端转发到高精度 OCR 服务（放大 + 锐化 + 双路合并去重）。
   代理不可用（未登录 / 后端未启动 / 独立部署）时，回退本机 8123 直连。
   ========================================================================== */
(function (global) {
  'use strict';

  const OCR_PROXY_PATH = '/api/platform/ocr/recognize';
  const OCR_PROXY_HEALTH = '/api/platform/ocr/health';
  const OCR_DIRECT = 'http://127.0.0.1:8123/api/ocr';
  const OCR_DIRECT_HEALTH = 'http://127.0.0.1:8123/api/ocr/health';
  // 【v1.1.0】独立识别服务新增的图像识别端点：一次拿到 boxes（带颜色）+ page 结构化结论
  const VISION_DIRECT = 'http://127.0.0.1:8123/api/vision/analyze';
  const VISION_HEALTH = 'http://127.0.0.1:8123/api/vision/health';
  // 生产 HTTPS 下优先走同源后端代理，直连只作为本机开发/未登录时的兜底
  const VISION_PROXY = '/api/platform/ocr/analyze';
  const VISION_PROXY_HEALTH = '/api/platform/ocr/vision/health';

  // 同源内嵌在主站 iframe 里时，localStorage 与父页共享，能直接取到登录态
  function authToken() {
    try { return localStorage.getItem('platformToken') || ''; } catch (e) { return ''; }
  }
  function apiBase() {
    try { return String(localStorage.getItem('apiBase') || '').replace(/\/$/, ''); } catch (e) { return ''; }
  }
  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('读取图片失败'));
      fr.readAsDataURL(file);
    });
  }

  let channel = '';
  function channelLabel() {
    return channel === 'proxy' ? '后端代理' : (channel === 'direct' ? '本地直连' : '未连接');
  }

  /**
   * 识别一张截图。
   * 返回格式与 OCR 服务一致：{ ok, width, height, boxes, elapsed }
   * 两条通道的返回结构相同，调用方无需区分。
   */
  async function recognize(file) {
    const problems = [];
    const token = authToken();
    if (token) {
      try {
        const dataUrl = await readAsDataUrl(file);
        const response = await fetch(apiBase() + OCR_PROXY_PATH, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({ image: dataUrl })
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || !data || !data.ok) {
          throw new Error((data && data.error) || ('HTTP ' + response.status));
        }
        channel = 'proxy';
        return data;
      } catch (err) {
        problems.push('后端代理：' + ((err && err.message) || err));
      }
    }
    try {
      const response = await fetch(OCR_DIRECT, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || !data.ok) {
        throw new Error((data && data.error) || ('识别服务返回 HTTP ' + response.status));
      }
      channel = 'direct';
      return data;
    } catch (err) {
      problems.push('本地直连：' + ((err && err.message) || err));
    }
    throw new Error(problems.join('；'));
  }

  /** 探测识别服务是否就绪：{ available, channel } */
  async function health() {
    const token = authToken();
    if (token) {
      try {
        const response = await fetch(apiBase() + OCR_PROXY_HEALTH, {
          headers: { 'Authorization': 'Bearer ' + token }
        });
        const data = await response.json().catch(() => null);
        // 识别接口要鉴权，登录态无效时不能把代理当成可用通道
        if (response.ok && data && data.ok && data.authenticated !== false) {
          channel = 'proxy';
          return { available: !!data.available, channel: 'proxy' };
        }
      } catch (e) { /* 代理不可用，继续试直连 */ }
    }
    try {
      const response = await fetch(OCR_DIRECT_HEALTH);
      const data = await response.json().catch(() => null);
      if (response.ok && data) {
        channel = 'direct';
        return { available: data.available !== false, channel: 'direct' };
      }
    } catch (e) { /* 直连也不可用 */ }
    channel = '';
    return { available: false, channel: '' };
  }

  /**
   * 【v1.1.0】图像识别：一次拿到 { ok, width, height, boxes, page, lines, capabilities, quality, elapsed }。
   * page 与数据端 game_ocr.parse_page() 同形状（land / march / team / teams / enemies / page ...）。
   * 老版本服务没有 /api/vision/analyze 时自动退回纯文字识别，并补 page: null，
   * 调用方判断 page 是否存在即可，不会突然报错。
   */
  async function analyze(file) {
    const problems = [];
    const token = authToken();
    if (token) {
      try {
        const dataUrl = await readAsDataUrl(file);
        const response = await fetch(apiBase() + VISION_PROXY, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({ image: dataUrl })
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || !data || !data.ok) {
          throw new Error((data && data.error) || ('HTTP ' + response.status));
        }
        channel = 'proxy';
        return data;
      } catch (err) {
        problems.push('后端代理：' + ((err && err.message) || err));
      }
    }
    try {
      const response = await fetch(VISION_DIRECT, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'image/png' },
        body: file
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || !data.ok) {
        throw new Error((data && data.error) || ('图像识别返回 HTTP ' + response.status));
      }
      channel = 'direct';
      return data;
    } catch (err) {
      problems.push('本地直连：' + ((err && err.message) || err));
    }
    // 老版本服务没有 /api/vision/analyze：退回纯文字识别，补 page: null
    try {
      const fallback = await recognize(file);
      fallback.page = null;
      fallback.warning = '图像识别不可用，已退回文字识别：' + problems.join('；');
      return fallback;
    } catch (e) {
      throw new Error(problems.join('；'));
    }
  }

  /** 图像识别能力探测：{ ok, capabilities, templates }，服务不可用时返回空能力。 */
  async function capabilities() {
    const token = authToken();
    if (token) {
      try {
        const response = await fetch(apiBase() + VISION_PROXY_HEALTH, {
          headers: { 'Authorization': 'Bearer ' + token }
        });
        const data = await response.json().catch(() => null);
        if (response.ok && data && data.ok && (data.capabilities || []).length) return data;
      } catch (e) { /* 代理不可用，继续试直连 */ }
    }
    try {
      const response = await fetch(VISION_HEALTH);
      const data = await response.json().catch(() => null);
      if (response.ok && data) return data;
    } catch (e) { /* 服务未启动 */ }
    return { ok: false, capabilities: [], templates: {} };
  }

  global.STZB_OCR = {
    recognize: recognize,
    analyze: analyze,
    capabilities: capabilities,
    health: health,
    channel: function () { return channel; },
    label: channelLabel,
    direct: OCR_DIRECT,
    vision: VISION_DIRECT
  };
})(window);
