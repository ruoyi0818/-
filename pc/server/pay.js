// 开源版：支付模块已移除（单机版无支付功能）
'use strict';
const express = require('express');
const router = express.Router();
router.all('*', (req, res) => res.status(404).json({ error: '单机版无支付功能' }));
module.exports = { router, activeMode: () => 'manual' };
