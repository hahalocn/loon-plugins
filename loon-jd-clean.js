// 京东去开屏广告 + 去开启通知弹窗 v3
// 挂 api.m.jd.com/client.action 响应：
//  - functionId=start：开屏广告 images 置 showTimes=0、时间推到 2030
//  - welcomeHome/basicConfig/getBubbleInfo 等：递归清掉含「开启通知」类文案的弹窗/气泡对象
// 兼容 JSON 与整段 Base64 两种响应体。
const VERSION = "v3";
const url = $request.url || "";
let body = $response.body || "";

function log(msg) { console.log("[jd-clean " + VERSION + "] " + msg); }

function b64decode(s) {
  // Loon 脚本环境无 atob 时用 Buffer 兜底
  if (typeof atob === "function") return decodeURIComponent(escape(atob(s)));
  return Buffer.from(s, "base64").toString("utf-8");
}
function b64encode(s) {
  if (typeof btoa === "function") return btoa(unescape(encodeURIComponent(s)));
  return Buffer.from(s, "utf-8").toString("base64");
}

// 含这些文案的对象视为「开启通知」引导弹窗，整段删掉
const NOTICE_TEXT = /开启通知|打开通知|打开系统通知|系统通知|去开启|通知提醒|及时获取.*(物流|进度)|物流进度.*通知|push.*(guide|notice)|notification.*(guide|prompt)/i;
// 这些 key 出现即视为营销气泡/弹窗容器（值是对象或数组时清空）
const POP_KEYS = /^(bubble|bubbleInfo|popWindow|popup|popUp|guideWindow|noticeGuide|pushGuide|notificationGuide|openNotification)$/i;

function cleanNotice(node) {
  if (Array.isArray(node)) {
    return node.filter(function (item) {
      if (item && typeof item === "object") {
        const s = JSON.stringify(item);
        if (s.length < 4000 && NOTICE_TEXT.test(s)) return false;
      }
      return true;
    }).map(cleanNotice);
  }
  if (node && typeof node === "object") {
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (POP_KEYS.test(k) && v && typeof v === "object") {
        node[k] = Array.isArray(v) ? [] : {};
        continue;
      }
      if (typeof v === "string" && NOTICE_TEXT.test(v)) { delete node[k]; continue; }
      if (/(push|notice|notification).*(guide|switch|enable|open|show)|(guide|switch).*(push|notice|notification)/i.test(k)) {
        node[k] = typeof v === "boolean" ? false : (typeof v === "number" ? 0 : "0");
        continue;
      }
      if (v && typeof v === "object") {
        const s = JSON.stringify(v);
        if (s.length < 4000 && NOTICE_TEXT.test(s) && /bubble|pop|guide|notice|push/i.test(k)) {
          delete node[k];
          continue;
        }
        node[k] = cleanNotice(v);
      }
    }
  }
  return node;
}

function cleanStart(obj) {
  if (Array.isArray(obj.images)) {
    obj.images.forEach(function (group) {
      if (Array.isArray(group)) group.forEach(function (img) {
        if (img && typeof img === "object") {
          img.showTimes = 0;
          img.onlineTime = "2030-12-24 00:00:00";
          img.referralsTime = "2030-12-25 00:00:00";
          img.time = 0;
        }
      });
    });
  }
  if ("countdown" in obj) obj.countdown = 100;
  if ("showTimesDaily" in obj) obj.showTimesDaily = 0;
  return obj;
}

try {
  const isB64 = !/^\s*[\[{]/.test(body) && /^[A-Za-z0-9+/=\s]+$/.test(body.trim());
  const text = isB64 ? b64decode(body.trim()) : body;
  let obj = JSON.parse(text);
  const fid = (url.match(/functionId=([A-Za-z0-9_]+)/) || [])[1] || "";
  if (fid === "start" || Array.isArray(obj.images)) obj = cleanStart(obj);
  obj = cleanNotice(obj);
  const out = JSON.stringify(obj);
  log(fid + " cleaned" + (isB64 ? " (base64)" : ""));
  $done({ body: isB64 ? b64encode(out) : out });
} catch (e) {
  log("skip: " + e);
  $done({});
}
