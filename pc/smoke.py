# -*- coding: utf-8 -*-
"""冒烟测试：构造隐藏 Tk 根 + mock API，逐页 build + on_show，捕获运行时崩溃。"""
import sys, os, traceback
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import tkinter as tk

import client.widgets as W

# 同步版 run_async：直接在主线程跑 work -> done/fail
def _sync_async(widget, work, done=None, fail=None):
    try:
        res = work()
    except Exception as e:
        if fail:
            fail(e)
        else:
            print("  [run_async error]", repr(e))
        return
    if done:
        done(res)

W.run_async = _sync_async


class MockApi:
    logged_in = True

    def me(self):
        return {"user": {"platform_role": "站长", "nickname": "测试"}}

    def current_alliance(self):
        return {"id": 2, "name": "测试同盟"}

    def alliances(self):
        return [
            {"id": 2, "name": "测试同盟", "orgLabel": "同盟", "memberCount": 5, "capacity": 50},
            {"id": 3, "name": "友盟", "orgLabel": "同盟", "memberCount": 3, "capacity": 40},
        ]

    # sandbox
    def sandbox(self, aid=None):
        return {
            "sandbox": {"min_x": 1, "min_y": 1, "max_x": 1501, "max_y": 1501},
            "allies": [{"id": 1, "name": "友军A", "side": "blue", "relation": "我方"},
                       {"id": 2, "name": "敌军B", "side": "red", "relation": "敌方"}],
            "tiles": [{"x": 100, "y": 100, "ownerName": "友军A", "label": "城", "battleId": 1},
                      {"x": 200, "y": 200, "ownerName": "敌军B", "label": "关", "battleId": 2}],
            "actions": [{"action": "出征", "xCoord": 150, "yCoord": 150, "landName": "要塞",
                         "teamKey": "一队", "garrisonCount": 1200, "marchSeconds": 180}],
        }
    def sandbox_range(self, *a): return {"ok": True}
    def sandbox_ally_add(self, *a): return {"ok": True}
    def sandbox_ally_del(self, *a): return {"ok": True}
    def sandbox_sync(self, *a): return {"assigned": 2, "hint": "ok"}

    # tasks
    def tasks(self, aid):
        return [{"id": 1, "title": "攻城", "task_time": "2026-10-28 20:00",
                 "place": "要塞", "coord": "100,200", "group_name": "一队",
                 "member_names": "张三、李四", "note": "速推"}]
    def task_add(self, *a): return {"ok": True}
    def task_update(self, *a): return {"ok": True}
    def task_delete(self, *a): return {"ok": True}

    # alliance
    def applications(self, aid, status="pending"):
        return [{"id": 1, "createdAt": "2026-10-28 19:00", "gameName": "玩家X",
                 "gameId": "12345", "allianceName": "测试同盟", "ocrOk": True,
                 "status": "pending", "ocrLines": ["玩家X", "战力 5000"]}]
    def application_review(self, *a): return {"ok": True}
    def contribution(self, aid):
        return {"config": {"flipScore": 0.15, "wuScore": 1},
                "members": [{"name": "张三", "rank": "盟主", "group": "一队",
                             "flipped": 10, "wu": 50000, "roadTasks": 2,
                             "siegeCount": 1, "score": 120}]}
    def contribution_save(self, *a): return {"ok": True}
    def visibility(self, aid):
        return {"battle": "alliance", "member": "admin", "road": "alliance",
                "forum": "alliance", "feedback": "alliance", "sandbox": "admin"}
    def visibility_save(self, *a): return {"ok": True}
    def merge_info(self, aid):
        return {"org": {"id": 2, "name": "测试同盟", "orgLabel": "同盟",
                        "memberCount": 5, "capacity": 50, "isLegion": False,
                        "subs": []},
                "memberCount": 5, "capacity": 50, "merges": [], "parent": None,
                "invites": []}
    def merge_do(self, *a): return {"ok": True, "errors": []}
    def merge_remove(self, *a): return {"ok": True}
    def org_status(self):
        return {"hasOrg": True, "org": {"id": 2, "name": "测试同盟", "orgLabel": "同盟",
                                        "memberCount": 5, "capacity": 50,
                                        "isLegion": False, "subs": []}}

    # forum / feedback
    def forum_list(self, cat="", kw=""):
        return [{"id": 1, "title": "招人", "category": "团纳新", "nickname": "张",
                 "replyCount": 2, "created_at": "2026-10-28 18:00"}]
    def forum_detail(self, pid):
        return {"id": 1, "title": "招人", "category": "团纳新", "nickname": "张",
                "created_at": "2026-10-28 18:00", "content": "来人",
                "contact": "QQ123", "replies": [{"nickname": "李", "created_at": "x",
                                                 "content": "我来"}]}
    def forum_post(self, *a): return {"ok": True}
    def forum_reply(self, *a): return {"ok": True}
    def feedback_list(self):
        return [{"id": 1, "created_at": "2026-10-28", "kind": "建议", "nickname": "张",
                 "content": "好用", "status": "待处理"}]
    def feedback_send(self, *a): return {"ok": True}
    def feedback_mark(self, *a): return {"ok": True}

    # channel（频道模式，移植自网页端 /api/platform/channel）
    def channel_bootstrap(self):
        return {
            "ok": True,
            "me": {"id": 1, "nickname": "测试", "tier": 3, "platform_role": "站长"},
            "types": {},
            "groups": [
                {"group": "routine", "channels": [
                    {"id": 1, "name": "测试频道", "channelNo": "ABC123",
                     "channelType": "sub", "announcement": "欢迎"},
                    {"id": 2, "name": "指挥频道", "channelNo": "XYZ789",
                     "channelType": "main"},
                ]},
            ],
        }
    def channel_state(self, cid):
        return {
            "ok": True,
            "channel": {"name": "测试频道", "channelNo": "ABC123",
                        "channelType": "sub", "announcement": "欢迎"},
            "role": "owner", "canManage": True,
            "online": [1, 2], "announcement": "欢迎",
            "messages": [
                {"id": 1, "senderName": "测试", "msgType": "text", "createdSec": 100,
                 "createdAt": "2026-01-01 00:00", "content": "大家好", "pinned": True,
                 "highlight": False, "tag": "公告"},
                {"id": 2, "senderName": "指挥", "msgType": "command", "createdSec": 200,
                 "createdAt": "2026-01-01 00:01", "content": "全军出击", "pinned": False,
                 "highlight": True},
            ],
            "members": [
                {"userId": 1, "gameName": "测试", "role": "owner"},
                {"userId": 2, "gameName": "指挥", "role": "manager"},
            ],
            "board": [
                {"id": 1, "kind": "rally", "title": "集结A", "content": "08:00", "status": "todo"},
                {"id": 2, "kind": "point", "title": "点位B", "content": "", "status": "doing"},
                {"id": 3, "kind": "announcement", "title": "公告", "content": "注意", "status": "done"},
            ],
        }
    def channel_applications(self, cid):
        return {"items": [{"userId": 3, "gameName": "申请者", "userName": "u3"}]}


class MockApp:
    def __init__(self):
        self.api = MockApi()
    def set_loading(self, on): pass


PAGES = [
    ("pages.sandbox", "SandboxPage"),
    ("pages.tasks", "TasksPage"),
    ("pages.alliance", "AlliancePage"),
    ("pages.forum", "ForumPage"),
    ("pages.feedback", "FeedbackPage"),
    ("pages.channel", "ChannelPage"),
]
# 也验证早先完成的核心页不致回归
PAGES += [
    ("pages.simulator", "SimulatorPage"),
    ("pages.codex", "CodexPage"),
    ("pages.compare", "ComparePage"),
    ("pages.analysis", "ReportAnalysisPage"),
]


def main():
    root = tk.Tk()
    root.withdraw()
    app = MockApp()
    failures = []
    for mod, cls in PAGES:
        try:
            m = __import__("client." + mod, fromlist=[cls])
            PageCls = getattr(m, cls)
            inst = PageCls(root, app)
            inst.pack(fill="both", expand=True)
            root.update_idletasks()
            # 触发数据加载
            try:
                inst.on_show()
                root.update_idletasks()
            except Exception as e:
                failures.append((mod + ".on_show", traceback.format_exc()))
            inst.destroy()
            print("OK  ", mod)
        except Exception as e:
            failures.append((mod + ".build", traceback.format_exc()))
            print("FAIL", mod)
    root.destroy()
    if failures:
        print("\n=== 失败 %d 个 ===" % len(failures))
        for name, tb in failures:
            print("\n--- %s ---\n%s" % (name, tb))
        sys.exit(1)
    print("\n全部 %d 个页面 build + on_show 通过" % len(PAGES))


if __name__ == "__main__":
    main()

