// 小红书 → 115 转存（Loon 版）
//
// 做什么：
//   ① 你刷小红书 App 时，把它返回的帖子数据（含 xsec_token）缓存到本地
//   ② 你点 ❤️ 或 ⭐ 时，**拦住请求不让它发往小红书**（所以作者不会收到任何通知），
//      同时把缓存的帖子发给 115lite 转存到网盘
//   ③ 返回一个伪造的「成功」响应，让 App 界面看起来一切正常
//
// 效果：
//   手机上：点赞/收藏按钮正常亮起，无任何异常
//   小红书上：什么都没发生（无痕）
//   115 网盘：图片已保存
//
// 规则（配套的 .lpx 插件里已配好，这里是说明）：
//   http-request  ^https?://[a-z0-9.-]*xiaohongshu\.com/api/sns/v1/note/(like|collect)
//   http-response ^https?://[a-z0-9.-]*xiaohongshu\.com/api/sns/(v6/homefeed|v1/note/(detailfeed/preload|imagefeed|videofeed)|v4/note/user/posted)

// 换成网络后，改这一行（ipconfig getifaddr en0 查当前 IP）
const VERSION = "v15";  // 脚本版本，日志里看 [xhs115 v14] 确认升级成功
const BACKENDS = ["http://192.168.31.108:11510", "http://100.89.90.94:11510"];  // 先局域网，后组网
const CACHE_KEY = "xhs115_notes_v2";
const CACHE_MAX = 400;          // 最多缓存多少条帖子
const NOTIFY = true;            // 是否弹通知

/* ---------------- 缓存（存 Loon 的 persistentStore） ---------------- */

function loadCache() {
  try {
    return JSON.parse($persistentStore.read(CACHE_KEY) || "{}");
  } catch (e) {
    return {};
  }
}

function saveCache(obj) {
  try {
    var keys = Object.keys(obj);
    if (keys.length > CACHE_MAX) {
      // 按时间戳裁掉最旧的
      keys.sort(function (a, b) { return (obj[a].t || 0) - (obj[b].t || 0); });
      for (var i = 0; i < keys.length - CACHE_MAX; i++) delete obj[keys[i]];
    }
    $persistentStore.write(JSON.stringify(obj), CACHE_KEY);
  } catch (e) {
    console.log("[xhs115] 写缓存失败: " + e);
  }
}

/* ---------------- 从各种响应里抽帖子 ---------------- */

// 从一条 note 数据里抽我们关心的字段
function pickTokenFrom(raw) {
  // 顶层字段（homefeed 老结构）
  var t = String(raw.xsec_token || raw.xsecToken || "").trim();
  if (t) return t;
  // 2026-12 起 imagefeed/详情页里 token 被挪进分享信息子字段：
  //   share_info.link / qq_mini_program_info.webpage_url
  //   mini_program_info.webpage_url / qq_mini_program_info.path
  // 这些 URL 里都带 xsec_token=xxx，正则兜底捞出来。
  var candidates = [
    raw.share_info && raw.share_info.link,
    raw.share_info && raw.share_info.webpage_url,
    raw.qq_mini_program_info && raw.qq_mini_program_info.webpage_url,
    raw.qq_mini_program_info && raw.qq_mini_program_info.path,
    raw.mini_program_info && raw.mini_program_info.webpage_url,
    raw.webpage_url,
    raw.link
  ];
  for (var i = 0; i < candidates.length; i++) {
    var s = String(candidates[i] || "");
    if (!s) continue;
    var m = s.match(/xsec_token=([A-Za-z0-9%_\-=+.]+)/);
    if (m) {
      try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
    }
  }
  return "";
}

function pickNote(raw) {
  if (!raw || typeof raw !== "object") return null;
  var id = String(raw.id || raw.note_id || raw.noteId || "").trim();
  var token = pickTokenFrom(raw);
  if (!id) return null;
  var u = raw.user || {};
  return {
    id: id,
    token: token,
    title: String(raw.display_title || raw.title || raw.desc || "").slice(0, 60),
    author: String(u.nickname || u.nick_name || u.name || "").slice(0, 40),
    authorId: String(u.userid || u.user_id || u.userId || "").slice(0, 40),
    likes: Number(raw.likes || 0),
    images: (raw.images_list || raw.image_list || raw.imageList || []).length,
    t: Date.now()
  };
}

// 把响应里所有像帖子的东西都捞出来
function harvest(bodyText) {
  var out = [];
  var j;
  try {
    j = JSON.parse(bodyText);
  } catch (e) {
    return out;
  }
  var data = j && j.data;
  if (!data) return out;

  function walk(node, depth) {
    if (!node || depth > 4) return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
      return;
    }
    if (typeof node !== "object") return;
    // 像一条帖子：有 id + (images_list 或 xsec_token)
    if ((node.id || node.note_id) && (node.images_list || node.image_list || node.xsec_token)) {
      var p = pickNote(node);
      if (p) out.push(p);
      return;
    }
    // note_list / items / preload_map 之类
    for (var k in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
      var v = node[k];
      if (v && typeof v === "object") walk(v, depth + 1);
    }
  }
  walk(data, 0);
  return out;
}

/* ---------------- 主流程 ---------------- */

function main() {
  var url = ($request && $request.url) || "";

  // ===== A. 拦截点赞 / 收藏 =====
  if (/\/note\/(like|collect)/.test(url)) {
    var isLike = /\/note\/like/.test(url);

    // 从请求体里取 note_id：
    //   like    → "oid=discovery.6acd840d00000000140014eb"（表单）
    //   collect → {"note_id":"6acd852b...","source":"explore_feed"}（JSON）
    var raw = ($request && $request.body) || "";
    var noteId = "";
    var m1 = raw.match(/oid=(?:discovery\.)?([0-9a-f]{16,})/i);
    if (m1) noteId = m1[1];
    if (!noteId) {
      var m2 = raw.match(/"note_id"\s*:\s*"([0-9a-f]{16,})"/i);
      if (m2) noteId = m2[1];
    }

    if (!noteId) {
      // 认不出来就放行，别把 App 弄坏
      console.log("[xhs115] 认不出 note_id，放行: " + raw.slice(0, 80));
      return done();
    }

    var cache = loadCache();
    var hit = cache[noteId];

    // 无论有没有缓存，都要先把请求掐掉（无痕是第一位的）
    var fake = isLike
      ? {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            code: 0, success: true, msg: "",
            data: {
              base_result: 0,
              likes: (hit ? hit.likes : 0) + 1,
              inlikes: true, n_dolikes: 0,
              show10_likes_gift: false,
              toast: ""
            },
            extra: { alertmsg: { msg: "" } }
          })
        }
      : {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ code: 0, success: true, msg: "成功", data: {}, result: 0 })
        };

    if (!hit || !hit.token) {
      console.log("[xhs115] 缓存里没有 " + noteId);
      if (NOTIFY) {
        $notification.post(
          "小红书转存",
          "没抓到这条帖子的数据",
          "退出帖子重进一次再点，或者先把首页刷一下"
        );
      }
      return $done({ response: fake });
    }

    // 有缓存 → 发给后端
    console.log("[xhs115 " + VERSION + "] 命中缓存: " + noteId + " 《" + hit.title + "》");
    var backendIdx = 0;
    function postBackend() {
    $httpClient.post(
      {
        url: BACKENDS[backendIdx] + "/api/xhs/save-app",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note_id: hit.id, xsec_token: hit.token, title_hint: hit.title }),
        timeout: backendIdx === 0 ? 4000 : 20000,
      },
      function (err, resp, data) {
        if (err && backendIdx < BACKENDS.length - 1) { backendIdx++; return postBackend(); }
        var status = (resp && resp.status) || "-";
        var raw = data === null || data === undefined ? "(空)" : String(data).slice(0, 100);
        var msg;
        var ok = false;
        try {
          var r = JSON.parse(data);
          if (r && r.success) {
            ok = true;
            msg = "正在存 " + ((r.data && r.data.count) || "?") + " 张图";
          } else if (r && r.error) {
            msg = "后端报错: " + String(r.error).slice(0, 60);
          } else {
            msg = "后端返回异常 | HTTP " + status + " | " + raw;
          }
        } catch (e) {
          msg = "响应解析失败 | HTTP " + status + " | " + raw;
        }
        console.log("[xhs115] err=" + (err || "无") + " status=" + status + " body=" + raw);
        if (!ok && err) msg = "连不上 115lite: " + String(err).slice(0, 60);
        if (NOTIFY) {
          $notification.post(
            (ok ? (isLike ? "❤️ " : "⭐ ") : "⚠️ ") + (hit.title || "这条帖子"),
            ok ? "已转存到 115" : "转存失败",
            ok ? msg + "（小红书那边没有留下任何记录）" : msg
          );
        }
        $done({ response: fake });
      }
    );
    }
    postBackend();
    return;
  }

  // ===== B. 缓存帖子数据 =====
  var body = ($response && $response.body) || "";
  if (typeof body !== "string" || body.length < 100) return done();

  var found = harvest(body);
  if (!found.length) return done();

  var cache2 = loadCache();
  var n = 0;
  for (var i = 0; i < found.length; i++) {
    var p = found[i];
    // 有 token 的优先；没 token 的不要覆盖已有的有 token 记录
    if (!p.token && cache2[p.id] && cache2[p.id].token) continue;
    cache2[p.id] = p;
    n++;
  }
  saveCache(cache2);
  console.log("[xhs115 " + VERSION + "] 缓存 " + n + " 条，总计 " + Object.keys(cache2).length + " 条");
  return done();
}

function done() {
  $done({});
}

try {
  main();
} catch (e) {
  console.log("[xhs115] 异常: " + String(e));
  $done({});
}
