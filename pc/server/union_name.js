// union_name.js — 盟名归一化与同一盟判定（无依赖，防循环 require）
//
// 背景：游戏里的盟名带「丨｜·ヽ」这类装饰符，同一家盟在战报、地图帧、成员名单里
// 常常写得不完全一样（「漢丨建宁中兴」/「汉建宁中兴」/「建宁中兴」）。以前很多地方
// 直接 `a === b` 比字符串，装饰符一变就判成「敌方」——沙盘整片变红、战报统计把
// 我方损失算成敌方。所有「是不是同一个盟」的判定统一走这里。
//
// 注意：本文件不能 require 任何东西（db.js ↔ alliance_scope.js 已经互相依赖，
// 再从这里引回去会拿到半初始化的 exports）。
'use strict';

const NOISE = /[\s\u3000|｜丨·・.。,，、;；:：\-—_~!！?？'"'"`()（）[\]【】<>《》]/g;

function norm(s) {
  return String(s == null ? '' : s).replace(NOISE, '').toLowerCase();
}

/** 两个盟名是否同一家：归一化后相等，或都 ≥3 字时互相包含（分盟/前后缀） */
function same(a, b) {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return x.length >= 3 && y.length >= 3 && (x.indexOf(y) >= 0 || y.indexOf(x) >= 0);
}

module.exports = { norm, same };
