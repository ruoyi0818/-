# -*- coding: utf-8 -*-
"""用户本地存储：可指定「存到哪里」和「从哪里读」。

链路里的第一层「本地端」（另一层是浏览器 IndexedDB 镜像）：
    数据端获取 -> 本地 SQLite（全量落盘 + outbox 断点续传）-> 上传云端同盟库

配置在 config.json 的 ``local_store`` 段，面板「本地数据」卡片可改，改完即时生效：

    "enabled": true              总开关
    "dir": ""                    存储目录；留空 = %LOCALAPPDATA%/StzbAssistant/data
                                 也可以直接填一个 .sqlite 文件路径
    "file": "capture_local.sqlite"  文件名（dir 已是文件时忽略）
    "read_source": "local"       local=读写入库 / file=读指定文件 / cloud=交给网页走云端
    "read_file": ""              read_source=file 时的库文件路径（可指向别的机器拷来的旧库）
    "read_tables": [...]         允许读取的表，空数组 = 全部
    "read_days": 0               只读取近 N 天，0 = 全部
    "raw_retention_days": 0      只清理「已同步」的 outbox 记录，0 = 不清理。
                                 reports_raw 是「所有战报存本地」的全量账本，
                                 永远不按天数删，否则本地端就失去兜底意义

所有异常都吞掉：本地库只是安全网，绝不能因为磁盘满/路径错就影响数据获取上报。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent
CONFIG_PATH = BASE_DIR / "config.json"

DEFAULT_LOCAL_STORE: Dict[str, Any] = {
    "enabled": True,
    "dir": "",
    "file": "capture_local_v2.sqlite",
    "read_source": "local",
    "read_file": "",
    "read_tables": ["reports_raw", "sync_outbox"],
    "read_days": 0,
    # 本地全量战报永久保留；这里只管「已同步的 outbox 记录」清理
    "raw_retention_days": 0,
    # 启动时扫 outbox 自动补传（断点续传）。关掉后只能靠 WS 实时通道。
    "upload_enabled": True,
    "upload_interval": 15,
}

# 只允许读这几张表，避免面板被当成任意 SQL 控制台
READABLE_TABLES = ("reports_raw", "sync_outbox", "sync_state")
READ_SOURCES = ("local", "file", "cloud")
DB_SUFFIX = (".sqlite", ".sqlite3", ".db")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS reports_raw (
  client_seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_key     TEXT UNIQUE,
  table_name    TEXT,
  battle_id     TEXT,
  payload_json  TEXT,
  created_at    TEXT
);
CREATE INDEX IF NOT EXISTS ix_reports_created ON reports_raw(created_at);
CREATE TABLE IF NOT EXISTS sync_outbox (
  client_seq    INTEGER PRIMARY KEY,
  dedup_key     TEXT,
  table_name    TEXT,
  payload_json  TEXT,
  state         TEXT DEFAULT 'pending',
  retry_at      REAL DEFAULT 0,
  created_at    TEXT
);
CREATE INDEX IF NOT EXISTS ix_outbox_state ON sync_outbox(state, client_seq);
CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT
);
"""


def default_dir() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "StzbAssistant", "data")


def normalize(part: Any) -> Dict[str, Any]:
    """合并默认值并纠正类型，避免手改 config.json 填错导致启动崩。"""
    cfg = dict(DEFAULT_LOCAL_STORE)
    if isinstance(part, dict):
        cfg.update(part)
    if str(cfg.get("read_source")) not in READ_SOURCES:
        cfg["read_source"] = "local"
    tables = cfg.get("read_tables")
    if not isinstance(tables, list):
        tables = list(READABLE_TABLES)
    cfg["read_tables"] = [str(t) for t in tables if str(t) in READABLE_TABLES]
    for key in ("read_days", "raw_retention_days"):
        try:
            cfg[key] = max(0, int(cfg.get(key) or 0))
        except Exception:
            cfg[key] = DEFAULT_LOCAL_STORE[key]
    cfg["enabled"] = bool(cfg.get("enabled", True))
    cfg["upload_enabled"] = bool(cfg.get("upload_enabled", True))
    try:
        cfg["upload_interval"] = max(5, min(600, int(cfg.get("upload_interval") or 15)))
    except Exception:
        cfg["upload_interval"] = 15
    return cfg


def expand(p: str) -> str:
    try:
        return os.path.abspath(os.path.expandvars(os.path.expanduser(str(p or "").strip())))
    except Exception:
        return ""


def resolve_paths(part: Any) -> Dict[str, str]:
    """把配置解析成「写入路径 / 读取路径 / 目录」。"""
    cfg = normalize(part)
    raw = str(cfg.get("dir") or "").strip()
    if raw:
        target = expand(raw)
        if target.lower().endswith(DB_SUFFIX):
            directory, filename = os.path.dirname(target), os.path.basename(target)
        else:
            directory = target
            filename = str(cfg.get("file") or "capture_local.sqlite").strip()
    else:
        directory, filename = default_dir(), str(cfg.get("file") or "capture_local.sqlite").strip()
    if not filename.lower().endswith(DB_SUFFIX):
        filename += ".sqlite"
    write_path = os.path.join(directory, filename)

    src = cfg["read_source"]
    if src == "file":
        read_path = expand(str(cfg.get("read_file") or "")) or write_path
    elif src == "cloud":
        read_path = ""
    else:
        read_path = write_path
    return {"dir": directory, "file": filename, "writePath": write_path, "readPath": read_path}


class LocalStore:
    def __init__(self, cfg: Optional[Dict[str, Any]] = None, log: Any = None) -> None:
        self.cfg = cfg if cfg is not None else self._read_cfg()
        self.log = log
        self._lock = threading.RLock()
        self._conn: Optional[sqlite3.Connection] = None
        self._conn_path = ""
        self._last_purge = 0.0

    @staticmethod
    def _read_cfg() -> Dict[str, Any]:
        try:
            return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def _say(self, text: str) -> None:
        if self.log and hasattr(self.log, "info"):
            try:
                self.log.info("本地数据", text)
            except Exception:
                pass

    @property
    def part(self) -> Dict[str, Any]:
        return normalize((self.cfg or {}).get("local_store"))

    def paths(self) -> Dict[str, str]:
        return resolve_paths((self.cfg or {}).get("local_store"))

    def on_config_changed(self) -> Dict[str, str]:
        """面板改完路径后调用：关掉旧连接，下次写自动连到新库。"""
        with self._lock:
            try:
                if self._conn:
                    self._conn.close()
            except Exception:
                pass
            self._conn = None
            self._conn_path = ""
        p = self.paths()
        self._say("本地库路径已切换：%s" % (p["writePath"] or "（关闭）"))
        return p

    def _write_conn(self) -> Optional[sqlite3.Connection]:
        cfg = self.part
        if not cfg["enabled"]:
            return None
        p = self.paths()
        path = p["writePath"]
        if not path:
            return None
        with self._lock:
            if self._conn is not None and self._conn_path == path:
                return self._conn
            try:
                if self._conn:
                    self._conn.close()
            except Exception:
                pass
            try:
                os.makedirs(p["dir"], exist_ok=True)
                con = sqlite3.connect(path, timeout=5, check_same_thread=False)
                con.execute("PRAGMA journal_mode=WAL")
                con.execute("PRAGMA synchronous=NORMAL")
                con.executescript(_SCHEMA)
                con.commit()
                self._conn, self._conn_path = con, path
                return con
            except Exception as e:
                self._conn, self._conn_path = None, ""
                self._say("本地库打开失败：%s" % e)
                return None

    @staticmethod
    def _dedup_key(vo: Dict[str, Any]) -> str:
        bid = str(vo.get("battleId") or vo.get("battle_id") or "").strip()
        if bid and bid != "0":
            return "id:" + bid
        raw = "|".join(str(vo.get(k) or "") for k in
                       ("attackName", "defendName", "timeStr", "result"))
        return "h:" + hashlib.sha1(raw.encode("utf-8", "ignore")).hexdigest()

    def save_reports(self, vos: List[Dict[str, Any]], table_name: str = "battle_report_other") -> int:
        """抓到战报就全量落盘 + 进 outbox。返回真正新写入的条数。"""
        if not vos:
            return 0
        con = self._write_conn()
        if con is None:
            return 0
        now = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        saved = 0
        try:
            with self._lock, con:
                for vo in vos:
                    if not isinstance(vo, dict):
                        continue
                    key = self._dedup_key(vo)
                    payload = json.dumps(vo, ensure_ascii=False, separators=(",", ":"))
                    cur = con.execute(
                        "INSERT OR IGNORE INTO reports_raw(dedup_key,table_name,battle_id,payload_json,created_at) "
                        "VALUES(?,?,?,?,?)",
                        (key, table_name, str(vo.get("battleId") or ""), payload, now))
                    if not cur.rowcount:
                        continue
                    seq = cur.lastrowid
                    con.execute(
                        "INSERT OR REPLACE INTO sync_outbox(client_seq,dedup_key,table_name,payload_json,state,retry_at,created_at) "
                        "VALUES(?,?,?,?,?,?,?)",
                        (seq, key, table_name, payload, "pending", 0.0, now))
                    saved += 1
        except Exception as e:
            self._say("本地库写入失败：%s" % e)
            return saved
        self._maybe_purge()
        return saved

    def mark_failed(self, dedup_keys: List[str], backoff_seconds: float = 0) -> int:
        """上传失败：标记 retry 并推后重试时间（指数退避），记录留在 outbox 里绝不丢。"""
        if not dedup_keys:
            return 0
        con = self._write_conn()
        if con is None:
            return 0
        delay = max(5.0, min(900.0, float(backoff_seconds or 0)))
        try:
            with self._lock, con:
                con.executemany(
                    "UPDATE sync_outbox SET state='retry', retry_at=? WHERE dedup_key=?",
                    [(time.time() + delay, k) for k in dedup_keys])
            return len(dedup_keys)
        except Exception:
            return 0

    # ---------- 通用 KV 元数据（sync_state 表，存 client_id / 数据纪元号等） ----------
    def get_meta(self, key: str):
        con = self._read_conn()
        if con is None:
            return None
        try:
            row = con.execute("SELECT value FROM sync_state WHERE key=?", (key,)).fetchone()
            return row[0] if row else None
        except Exception:
            return None

    def set_meta(self, key: str, value: str) -> None:
        con = self._write_conn()
        if con is None:
            return
        with self._lock, con:
            con.execute("INSERT OR REPLACE INTO sync_state(key,value) VALUES(?,?)", (key, str(value)))

    def client_id(self) -> str:
        """本客户端稳定 ID，写进 sync_state；push 的 clientId/收据都靠它幂等。"""
        con = self._write_conn()
        if con is None:
            return "capture-local"
        try:
            with self._lock, con:
                row = con.execute("SELECT value FROM sync_state WHERE key='client_id'").fetchone()
                if row and row[0]:
                    return str(row[0])
                cid = "capture-" + uuid.uuid4().hex[:12]
                con.execute("INSERT OR REPLACE INTO sync_state(key,value) VALUES('client_id',?)", (cid,))
                return cid
        except Exception:
            return "capture-local"

    def export_to(self, dest: str) -> Dict[str, Any]:
        """导出整库到指定路径（sqlite backup API，热库也能安全复制）。"""
        if not dest:
            return {"ok": False, "message": "请指定导出路径"}
        con = self._write_conn()
        if con is None:
            return {"ok": False, "message": "本地库未启用或不可写"}
        try:
            parent = os.path.dirname(os.path.abspath(dest))
            os.makedirs(parent, exist_ok=True)
            out = sqlite3.connect(dest)
            try:
                with self._lock:
                    con.backup(out)
            finally:
                out.close()
            return {"ok": True, "path": dest, "bytes": os.path.getsize(dest)}
        except Exception as e:
            return {"ok": False, "message": "导出失败：%s" % e}

    def clear_all(self, confirm: bool = False) -> Dict[str, Any]:
        """清空本地库（#36③：本地存全量战报属敏感数据，必须提供一键清空）。"""
        if not confirm:
            return {"ok": False, "message": "需要二次确认（confirm=true）"}
        con = self._write_conn()
        if con is None:
            return {"ok": False, "message": "本地库未启用或不可写"}
        try:
            with self._lock, con:
                for t in ("reports_raw", "sync_outbox", "sync_state"):
                    con.execute("DELETE FROM %s" % t)
            try:
                con.execute("VACUUM")
            except Exception:
                pass
            return {"ok": True, "message": "本地战报与队列已清空，原始库文件保留"}
        except Exception as e:
            return {"ok": False, "message": "清空失败：%s" % e}

    def mark_synced(self, dedup_keys: List[str]) -> int:
        if not dedup_keys:
            return 0
        con = self._write_conn()
        if con is None:
            return 0
        try:
            with self._lock, con:
                con.executemany("UPDATE sync_outbox SET state='synced' WHERE dedup_key=?",
                                [(k,) for k in dedup_keys])
            return len(dedup_keys)
        except Exception:
            return 0

    def pending(self, limit: int = 200) -> List[Dict[str, Any]]:
        con = self._write_conn()
        if con is None:
            return []
        try:
            with self._lock:
                rows = con.execute(
                    "SELECT client_seq,dedup_key,table_name,payload_json,state FROM sync_outbox "
                    "WHERE state!='synced' AND IFNULL(retry_at,0)<=? ORDER BY client_seq LIMIT ?",
                    (time.time(), int(limit),)).fetchall()
            return [{"clientSeq": r[0], "dedupKey": r[1], "table": r[2],
                     "payload": r[3], "state": r[4]} for r in rows]
        except Exception:
            return []

    def _maybe_purge(self) -> None:
        days = self.part["raw_retention_days"]
        if not days or time.time() - self._last_purge < 300:
            return
        self._last_purge = time.time()
        con = self._write_conn()
        if con is None:
            return
        cut = (dt.datetime.now() - dt.timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
        try:
            with self._lock, con:
                # 绝不删 reports_raw：那是「所有战报存本地」的全量账本。
                # 只把已成功上传的队列记录清掉，避免 outbox 无限膨胀。
                con.execute("DELETE FROM sync_outbox WHERE state='synced' AND created_at < ?", (cut,))
        except Exception:
            pass

    def _read_conn(self) -> Optional[sqlite3.Connection]:
        p = self.paths()
        path = p["readPath"]
        if not path or not os.path.isfile(path):
            return None
        try:
            return sqlite3.connect("file:" + path.replace("\\", "/") + "?mode=ro", uri=True, timeout=3)
        except Exception:
            return None

    def read(self, tables: Optional[List[str]] = None, days: Optional[int] = None,
             limit: int = 50) -> Dict[str, Any]:
        """按面板指定的「读取来源 / 表 / 天数」读数据（只读，用于预览与本地页面取数）。"""
        cfg = self.part
        p = self.paths()
        if cfg["read_source"] == "cloud":
            return {"ok": True, "source": "cloud", "readPath": "", "tables": {},
                    "hint": "已切到云端读取：数据由网页端同步接口提供，本地库不参与读取。"}
        want = [str(t) for t in (tables if tables is not None else cfg["read_tables"])
                if str(t) in READABLE_TABLES]
        if not want:
            want = list(READABLE_TABLES)
        n_days = cfg["read_days"] if days is None else max(0, int(days or 0))
        cut = (dt.datetime.now() - dt.timedelta(days=n_days)).strftime("%Y-%m-%d %H:%M:%S") if n_days else ""
        if not p["readPath"] or not os.path.isfile(p["readPath"]):
            return {"ok": False, "source": cfg["read_source"], "readPath": p["readPath"],
                    "tables": {}, "hint": "指定的读取文件不存在：%s" % (p["readPath"] or "未填写路径")}
        con = self._read_conn()
        if con is None:
            return {"ok": False, "source": cfg["read_source"], "readPath": p["readPath"],
                    "tables": {}, "hint": "读取源不是有效的 SQLite 文件，请检查「存储目录 / 读取文件」。"}
        out: Dict[str, Any] = {}
        try:
            exists = {r[0] for r in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            for t in want:
                if t not in exists:
                    out[t] = {"count": 0, "rows": [], "hint": "该库里没有这张表"}
                    continue
                sql = "SELECT * FROM %s" % t
                args: List[Any] = []
                if cut and t in ("reports_raw", "sync_outbox"):
                    sql += " WHERE created_at >= ?"
                    args.append(cut)
                sql += " ORDER BY 1 DESC LIMIT ?"
                args.append(min(500, max(1, int(limit))))
                cols = [d[0] for d in con.execute("SELECT * FROM %s LIMIT 0" % t).description]
                rows = [dict(zip(cols, r)) for r in con.execute(sql, args).fetchall()]
                total = con.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0]
                # 预览里不回传大 payload，避免面板卡死
                for r in rows:
                    if isinstance(r.get("payload_json"), str) and len(r["payload_json"]) > 400:
                        r["payload_json"] = r["payload_json"][:400] + "…"
                out[t] = {"count": total, "rows": rows}
        except Exception as e:
            return {"ok": False, "source": cfg["read_source"], "readPath": p["readPath"],
                    "tables": {}, "hint": "读取失败：%s" % e}
        finally:
            try:
                con.close()
            except Exception:
                pass
        return {"ok": True, "source": cfg["read_source"], "readPath": p["readPath"],
                "days": n_days, "tables": out}

    def stats(self) -> Dict[str, Any]:
        cfg = self.part
        p = self.paths()
        info: Dict[str, Any] = {
            "enabled": cfg["enabled"], "dir": p["dir"], "file": p["file"],
            "writePath": p["writePath"], "readPath": p["readPath"],
            "readSource": cfg["read_source"], "readFile": str(cfg.get("read_file") or ""),
            "readTables": cfg["read_tables"], "readDays": cfg["read_days"],
            "rawRetentionDays": cfg["raw_retention_days"],
            "uploadEnabled": cfg["upload_enabled"],
            "uploadInterval": cfg["upload_interval"],
            "fileExists": os.path.isfile(p["writePath"]),
            "fileSize": os.path.getsize(p["writePath"]) if os.path.isfile(p["writePath"]) else 0,
            "counts": {}, "pending": 0,
        }
        con = self._write_conn() if cfg["enabled"] else None
        if con is None:
            return info
        try:
            with self._lock:
                for t in READABLE_TABLES:
                    info["counts"][t] = con.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0]
                info["pending"] = con.execute(
                    "SELECT COUNT(*) FROM sync_outbox WHERE state!='synced'").fetchone()[0]
        except Exception:
            pass
        return info

    def close(self) -> None:
        with self._lock:
            try:
                if self._conn:
                    self._conn.close()
            except Exception:
                pass
            self._conn, self._conn_path = None, ""


_STORE: Optional[LocalStore] = None


def get_store(cfg: Optional[Dict[str, Any]] = None, log: Any = None) -> LocalStore:
    """全局单例：数据获取线程、面板、--cli 模式拿到的是同一个本地库。"""
    global _STORE
    if _STORE is None:
        _STORE = LocalStore(cfg, log)
    else:
        if cfg is not None:
            _STORE.cfg = cfg
        if log is not None:
            _STORE.log = log
    return _STORE
