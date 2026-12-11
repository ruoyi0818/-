// 开源版：微信公众号模块已移除（单机版无公众号功能）
'use strict';
const express = require('express');
const router = express.Router();
router.all('*', (req, res) => res.status(404).json({ error: '单机版无微信功能' }));
module.exports = { router, apiRouter: router };
