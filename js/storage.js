// @ts-nocheck
/* ==========================================================================
   storage.js —— 4 份核心 JSON 的读写、旧版 localStorage 平滑迁移、
   备份导出（默认脱敏）/ 导入，以及课表数据结构与展示工具函数
   ========================================================================== */

export const KEYS = {
  CONFIG: 'coach_api_config',
  PROFILE: 'coach_user_profile',
  PLAN: 'coach_workout_plan',
  LOGS: 'coach_workout_logs',
  SETTINGS: 'mst_pro_settings_v2',
  GATE: 'mst_pro_gate_v1',
  ACCESS_PIN: 'coach_access_pin_v1',
  LEGACY_WORKOUTS: 'mst_pro_workouts_v2',
  LEGACY_LOGS: 'mst_pro_logs_v2'
};

export const PROFILE_DIMENSIONS = [
  { key: 'goals', label: '核心目标与体形' },
  { key: 'baselines', label: '真实体能基线' },
  { key: 'equipment_constraints', label: '器械与时间' },
  { key: 'joint_history', label: '关节与伤病史' },
  { key: 'recovery_lifestyle', label: '睡眠与恢复' },
  { key: 'preferences', label: '动作偏好与排斥' }
];

export const DEFAULT_CONFIG = {
  mode: 'worker_proxy',
  workerUrl: '',
  customBaseUrl: 'https://api.deepseek.com/v1',
  customApiKey: '',
  fastModel: 'deepseek-flash',
  reasoningModel: 'deepseek-v4-pro'
};

export function defaultProfile() {
  return {
    completeness: 0,
    goals: {},
    baselines: {},
    equipment_constraints: {},
    joint_history: {},
    recovery_lifestyle: {},
    preferences: {}
  };
}

/* ---------------------------- 工具函数 ---------------------------- */
export function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function formatDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatSec(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function genId(prefix) {
  return `${prefix || 'id'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function lsGet(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}
function lsSet(key, val) {
  try { localStorage.setItem(key, val); return true; } catch (e) { return false; }
}
function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/* ------------------------ 默认课表（规范化结构） ------------------------ */
export const DEFAULT_WORKOUTS = [
  {
    id: 'A',
    code: 'A 课',
    name: '上肢 + 抓握 + 核心',
    recLabel: '周一、周四',
    recDays: [1, 4],
    exercises: [
      {
        id: 'a-pullup',
        name: '引体向上进阶（周一负重+5~8kg或慢放正手 / 周四毛巾或对握）',
        mode: 'reps', variant: 'strength', perSide: false,
        level: 1, sets: 4, target: 7, cap: 12, reset: 6, restSec: 120,
        tempo: '爆发拉起1秒·顶停1秒·慢放3秒',
        cues: '爆发拉起1秒 → 顶停1秒 → 慢放3秒，前3组留2次余力'
      },
      {
        id: 'a-pushup',
        name: '俯卧撑杠杆进阶（弓箭手俯卧撑 / 伪俄式前倾）',
        mode: 'reps', variant: 'strength', perSide: false,
        level: 1, sets: 4, target: 8, cap: 12, reset: 6, restSec: 90,
        tempo: '3秒慢下·底停1秒',
        cues: '3秒慢下、底停1秒，胸肩全程绷紧'
      },
      {
        id: 'a-plank',
        name: '高张力护腰核心（长杠杆平板支撑）',
        mode: 'timer', variant: 'strength', perSide: false,
        level: 1, sets: 3, target: 30, cap: 45, reset: 25, restSec: 75,
        tempo: '静态保持',
        cues: '手肘前移至头顶下方，臀腹死紧发抖即到位'
      },
      {
        id: 'a-grip',
        name: '抓握极限强化（双毛巾悬垂 / 单手辅助悬垂）',
        mode: 'timer', variant: 'strength', perSide: false,
        level: 1, sets: 3, target: 30, cap: 45, reset: 25, restSec: 90,
        tempo: '静态保持',
        cues: '抓紧毛巾，强化手指屈肌与前臂力量'
      }
    ]
  },
  {
    id: 'B',
    code: 'B 课',
    name: '下肢大力 + 真腰力',
    recLabel: '周二、周五',
    recDays: [2, 5],
    exercises: [
      {
        id: 'b-split-squat',
        name: '单腿蹲进阶（手枪深蹲 / 负重保加利亚分腿蹲，每侧）',
        mode: 'reps', variant: 'strength', perSide: true,
        level: 1, sets: 4, target: 7, cap: 12, reset: 6, restSec: 105,
        tempo: '3秒下放·底停1秒·爆发蹬起',
        cues: '左右做完算1组；3秒下放、底停1秒爆发蹬起'
      },
      {
        id: 'b-rdl',
        name: '单腿哑铃罗马尼亚硬拉（每侧）',
        mode: 'reps', variant: 'strength', perSide: true,
        level: 1, sets: 4, target: 8, cap: 12, reset: 6, restSec: 90,
        tempo: '3秒下放·挺直腰背',
        cues: '挺直腰背、臀部后推，强力保护后链与腘绳肌'
      },
      {
        id: 'b-wall-sit',
        name: '双腿靠墙静蹲',
        mode: 'timer', variant: 'strength', perSide: false,
        level: 1, sets: 3, target: 30, cap: 45, reset: 25, restSec: 75,
        tempo: '静态保持',
        cues: '屈膝约90°、膝盖对准脚尖，背贴墙保持张力'
      },
      {
        id: 'b-suitcase',
        name: '单手提箱行走（单手持重哑铃农夫走，每侧）',
        mode: 'timer', variant: 'strength', perSide: true,
        level: 1, sets: 3, target: 40, cap: 50, reset: 30, restSec: 60,
        tempo: '稳定步速·躯干不侧歪',
        cues: '身体绝对中立不侧歪，榨干腰侧核心与握力'
      }
    ]
  },
  {
    id: 'C',
    code: 'C 课',
    name: '快肌心肺 + 柔韧',
    recLabel: '周三、周六',
    recDays: [3, 6],
    exercises: [
      {
        id: 'c-jump',
        name: '神经爆发纵跳（周三重点，周六可跳过）',
        mode: 'reps', variant: 'strength', perSide: false,
        level: 1, sets: 4, target: 5, cap: 6, reset: 4, restSec: 90,
        tempo: '爆发起跳·屈膝缓冲',
        cues: '精力最满时全力起跳，屈膝无声轻柔落地'
      },
      {
        id: 'c-sprint',
        name: '高质冲刺型间歇（全力高抬腿）',
        mode: 'timer', variant: 'cardio', perSide: false,
        level: 1, sets: 8, target: 20, cap: 12, reset: 8, restSec: 40, minRest: 20,
        tempo: '最高步频',
        cues: '20秒保持最高步频不掉速，40秒恢复保跟腱'
      },
      {
        id: 'c-stretch',
        name: '拉伸踢腿 + 髋踝放松',
        mode: 'timer', variant: 'mobility', perSide: false,
        level: 1, sets: 1, target: 600, cap: 600, reset: 600, restSec: 0,
        tempo: '缓慢放松',
        cues: '重点松解髂腰肌、腘绳肌与小腿跟腱'
      }
    ]
  },
  {
    id: 'REST',
    code: '恢复日',
    name: '脊柱减压与完整修复',
    recLabel: '周日',
    recDays: [0],
    exercises: [
      {
        id: 'rest-hang',
        name: '轻松单杠悬垂（脊柱减压）',
        mode: 'timer', variant: 'mobility', perSide: false,
        level: 1, sets: 2, target: 20, cap: 20, reset: 20, restSec: 40,
        tempo: '放松悬垂',
        cues: '不力竭、不跳跃，温和牵引脊柱'
      },
      {
        id: 'rest-walk',
        name: '户外散步与全身放松',
        mode: 'reps', variant: 'mobility', perSide: false,
        level: 1, sets: 1, target: 1, cap: 1, reset: 1, restSec: 0,
        tempo: '',
        cues: '给中枢神经与肌腱留出完整超量恢复窗口'
      }
    ]
  }
];

/* ------------------------ 规范化（兼容旧结构） ------------------------ */
export function normalizeExercise(ex, fallbackId) {
  const src = ex || {};
  const legacyMode = src.mode;
  let mode;
  if (legacyMode === 'reps' || legacyMode === 'timer') {
    mode = legacyMode;
  } else if (legacyMode === 'static' || legacyMode === 'cardio') {
    mode = 'timer';
  } else if (legacyMode === 'mobility') {
    mode = (Number(src.duration) || 0) > 0 ? 'timer' : 'reps';
  } else {
    mode = 'reps';
  }
  const variant = src.variant
    || (legacyMode === 'cardio' ? 'cardio' : legacyMode === 'mobility' ? 'mobility' : 'strength');

  const fallbackTarget = mode === 'timer'
    ? num(src.duration, 30)
    : num(src.reps, 8);
  const target = Math.max(0, Math.round(num(src.target !== undefined ? src.target : fallbackTarget, fallbackTarget)));
  const out = {
    id: src.id || fallbackId || genId('ex'),
    name: String(src.name || '未命名动作'),
    mode,
    variant,
    perSide: Boolean(src.perSide),
    level: Math.max(1, Math.round(num(src.level, 1))),
    sets: Math.max(1, Math.round(num(src.sets, 3))),
    target,
    cap: Math.max(1, Math.round(num(src.cap, mode === 'timer' ? 45 : 12))),
    reset: Math.max(1, Math.round(num(src.reset, mode === 'timer' ? 25 : 6))),
    restSec: Math.max(0, Math.round(num(src.restSec !== undefined ? src.restSec : src.rest, 90))),
    tempo: String(src.tempo || ''),
    cues: String(src.cues !== undefined ? src.cues : (src.cue || ''))
  };
  if (src.minRest !== undefined) out.minRest = Math.max(0, Math.round(num(src.minRest, 20)));
  return out;
}

export function normalizeWorkout(w, idx) {
  const src = w || {};
  const id = src.id || (idx === 0 ? 'A' : `W${idx + 1}`);
  const exercises = Array.isArray(src.exercises)
    ? src.exercises.map((ex, i) => normalizeExercise(ex, `${id}-ex${i + 1}`))
    : [];
  return {
    id,
    code: String(src.code || id),
    name: String(src.name || '训练课表'),
    recLabel: String(src.recLabel || ''),
    recDays: Array.isArray(src.recDays) ? src.recDays : [],
    exercises
  };
}

export function defaultPlan() {
  return {
    version: 3,
    updatedAt: Date.now(),
    planSummary: '',
    workouts: clone(DEFAULT_WORKOUTS)
  };
}

export function normalizePlan(plan) {
  const src = Array.isArray(plan) ? { workouts: plan }
    : (plan && typeof plan === 'object' ? plan : {});
  const workoutsIn = Array.isArray(src.workouts) ? src.workouts : clone(DEFAULT_WORKOUTS);
  const workouts = workoutsIn.map((w, i) => normalizeWorkout(w, i));
  return {
    version: 3,
    updatedAt: num(src.updatedAt, Date.now()),
    planSummary: String(src.planSummary || ''),
    workouts: workouts.length ? workouts : clone(DEFAULT_WORKOUTS)
  };
}

export function normalizeLog(l) {
  const src = l || {};
  const fb = src.feedback && typeof src.feedback === 'object' ? src.feedback : {};
  const srpe = num(fb.srpe !== undefined ? fb.srpe : src.rpe, 7);
  const feedback = {
    srpe,
    breathing: String(fb.breathing || ''),
    muscleFeel: String(fb.muscleFeel || ''),
    neuralEnergy: String(fb.neuralEnergy || ''),
    jointFlags: Array.isArray(fb.jointFlags) ? fb.jointFlags.map(String) : [],
    note: String(fb.note || '')
  };
  const durationSec = Math.max(0, Math.round(num(src.durationSec, 0)));
  const out = {
    id: src.id || Date.now(),
    date: String(src.date || formatDateKey(new Date())),
    timestamp: num(src.timestamp, Date.now()),
    dayKey: String(src.dayKey || src.workoutId || ''),
    workoutId: String(src.workoutId || src.dayKey || ''),
    workoutCode: String(src.workoutCode || src.workoutId || ''),
    durationMin: num(src.durationMin, Math.round(durationSec / 6) / 10),
    feedback,
    aiDiagnosis: String(src.aiDiagnosis || ''),
    reasoningSummary: String(src.reasoningSummary || ''),
    appliedChanges: Array.isArray(src.appliedChanges) ? src.appliedChanges : [],
    mode: String(src.mode || 'legacy'),
    // 兼容旧统计/展示字段
    rpe: srpe,
    status: String(src.status || (feedback.jointFlags.length ? 'joint' : 'normal')),
    deload: Boolean(src.deload),
    adopted: Boolean(src.adopted),
    isTempBuffer: Boolean(src.isTempBuffer),
    durationSec
  };
  return out;
}

export function convertLegacyLog(l) {
  const src = l || {};
  return normalizeLog({
    id: src.id,
    date: src.date,
    timestamp: src.timestamp,
    workoutId: src.workoutId,
    workoutCode: src.workoutCode || src.workoutId,
    durationSec: src.durationSec,
    feedback: {
      srpe: num(src.rpe, 7),
      breathing: '',
      muscleFeel: '',
      neuralEnergy: '',
      jointFlags: src.status === 'joint' ? ['未指明'] : [],
      note: ''
    },
    aiDiagnosis: '',
    reasoningSummary: '',
    appliedChanges: [],
    mode: 'legacy',
    rpe: src.rpe,
    status: src.status,
    deload: src.deload,
    adopted: src.adopted,
    isTempBuffer: src.isTempBuffer
  });
}

/* ---------------------------- 读写 4 份核心 JSON ---------------------------- */
export function loadConfig() {
  try {
    const raw = lsGet(KEYS.CONFIG);
    if (!raw) return clone(DEFAULT_CONFIG);
    return Object.assign(clone(DEFAULT_CONFIG), JSON.parse(raw));
  } catch (e) {
    return clone(DEFAULT_CONFIG);
  }
}
export function saveConfig(cfg) {
  const merged = Object.assign(clone(DEFAULT_CONFIG), cfg || {});
  lsSet(KEYS.CONFIG, JSON.stringify(merged));
  return merged;
}

export function loadProfile() {
  try {
    const raw = lsGet(KEYS.PROFILE);
    if (!raw) return defaultProfile();
    const p = JSON.parse(raw);
    return Object.assign(defaultProfile(), p);
  } catch (e) {
    return defaultProfile();
  }
}
export function saveProfile(profile) {
  const p = Object.assign(defaultProfile(), profile || {});
  lsSet(KEYS.PROFILE, JSON.stringify(p));
  return p;
}

export function loadPlan() {
  try {
    const raw = lsGet(KEYS.PLAN);
    if (!raw) return defaultPlan();
    return normalizePlan(JSON.parse(raw));
  } catch (e) {
    return defaultPlan();
  }
}
export function savePlan(plan) {
  const p = normalizePlan(Object.assign({}, plan, { updatedAt: Date.now() }));
  lsSet(KEYS.PLAN, JSON.stringify(p));
  return p;
}

export function loadLogs() {
  try {
    const raw = lsGet(KEYS.LOGS);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(normalizeLog) : [];
  } catch (e) {
    return [];
  }
}
export function saveLogs(logs) {
  lsSet(KEYS.LOGS, JSON.stringify((logs || []).map(normalizeLog)));
}
export function addLog(log) {
  const logs = loadLogs();
  logs.push(normalizeLog(log));
  saveLogs(logs);
  return logs;
}

export function loadSettings() {
  try {
    const raw = lsGet(KEYS.SETTINGS);
    return Object.assign({ sound: true, voice: true }, raw ? JSON.parse(raw) : {});
  } catch (e) {
    return { sound: true, voice: true };
  }
}
export function saveSettings(settings) {
  const s = Object.assign({ sound: true, voice: true }, settings || {});
  lsSet(KEYS.SETTINGS, JSON.stringify(s));
  return s;
}

export function getAccessPin() {
  return lsGet(KEYS.ACCESS_PIN) || '';
}
export function setAccessPin(pin) {
  lsSet(KEYS.ACCESS_PIN, String(pin || ''));
}

/* ---------------------------- 旧数据迁移 ---------------------------- */
export function migrateLegacy() {
  // 课表：新库缺失时从旧键迁移，旧键保持只读不删除
  if (!lsGet(KEYS.PLAN)) {
    const legacy = lsGet(KEYS.LEGACY_WORKOUTS);
    if (legacy) {
      try {
        savePlan(normalizePlan({ workouts: JSON.parse(legacy) }));
      } catch (e) {
        savePlan(defaultPlan());
      }
    } else {
      savePlan(defaultPlan());
    }
  } else {
    // 已存在的新课表也每次规范化一次（保证动作有 id 且字段齐全）
    savePlan(loadPlan());
  }

  // 日志：新库缺失时从旧键迁移
  if (!lsGet(KEYS.LOGS)) {
    const legacyLogs = lsGet(KEYS.LEGACY_LOGS);
    if (legacyLogs) {
      try {
        const arr = JSON.parse(legacyLogs);
        saveLogs(Array.isArray(arr) ? arr.map(convertLegacyLog) : []);
      } catch (e) {
        saveLogs([]);
      }
    } else {
      saveLogs([]);
    }
  } else {
    saveLogs(loadLogs());
  }

  if (!lsGet(KEYS.CONFIG)) saveConfig(DEFAULT_CONFIG);
  if (!lsGet(KEYS.PROFILE)) saveProfile(defaultProfile());
}

/* ---------------------------- 备份导出/导入 ---------------------------- */
export function exportBackup(options) {
  const desensitize = !options || options.desensitize !== false;
  const cfg = loadConfig();
  const cfgOut = Object.assign({}, cfg);
  if (desensitize) {
    cfgOut.customApiKey = '';
    if (cfgOut.workerUrl) cfgOut.workerUrl = '';
  }
  return JSON.stringify({
    version: 3,
    exportedAt: new Date().toISOString(),
    config: cfgOut,
    profile: loadProfile(),
    plan: loadPlan(),
    logs: loadLogs(),
    settings: loadSettings()
  }, null, 2);
}

export function importBackup(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || '').trim());
  } catch (e) {
    throw new Error('JSON 格式无效');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('备份内容无效');

  // 新版（v3：plan/profile/config/logs）
  if (parsed.plan || parsed.profile || parsed.feedbackVersion) {
    if (parsed.plan) savePlan(normalizePlan(parsed.plan));
    if (parsed.profile) saveProfile(parsed.profile);
    if (parsed.logs && Array.isArray(parsed.logs)) saveLogs(parsed.logs.map(normalizeLog));
    if (parsed.config) {
      const cur = loadConfig();
      const incoming = Object.assign({}, parsed.config);
      // 脱敏导出里的空 API Key 不覆盖本机已有配置
      if (!incoming.customApiKey && cur.customApiKey) incoming.customApiKey = cur.customApiKey;
      if (!incoming.workerUrl && cur.workerUrl) incoming.workerUrl = cur.workerUrl;
      saveConfig(incoming);
    }
    if (parsed.settings) saveSettings(parsed.settings);
    return true;
  }

  // 旧版 v2 备份（workouts / logs / settings）
  if (Array.isArray(parsed.workouts)) {
    savePlan(normalizePlan({ workouts: parsed.workouts }));
    if (Array.isArray(parsed.logs)) saveLogs(parsed.logs.map(convertLegacyLog));
    if (parsed.settings) saveSettings(parsed.settings);
    return true;
  }

  // 兼容旧版直接给一个 workouts 数组
  if (Array.isArray(parsed)) {
    savePlan(normalizePlan({ workouts: parsed }));
    return true;
  }
  throw new Error('备份内容缺少有效字段');
}

/* ---------------------------- 展示与播放辅助函数 ---------------------------- */
export function isTimerExercise(ex) {
  return ex.mode === 'timer';
}

// 单侧动作：左右两侧各做一遍，计时类动作总时长自动翻倍
export function effectiveDuration(ex) {
  const d = Math.max(1, Number(ex.target) || 20);
  return ex.perSide ? d * 2 : d;
}

export function targetLabel(ex) {
  if (isTimerExercise(ex)) {
    const d = Number(ex.target) || 0;
    return ex.perSide ? `每侧${d}秒 · 共${d * 2}秒` : `${d}秒`;
  }
  const r = Number(ex.target) || 0;
  return ex.perSide ? `每侧${r}次` : `${r}次`;
}

export function modeLabel(ex) {
  if (ex.variant === 'cardio') return '有氧间歇';
  if (ex.variant === 'mobility') return '柔韧放松';
  return ex.mode === 'timer' ? '静态计时' : '计次';
}

export function cueText(ex, fallback) {
  let t = ex.cues || fallback || '';
  if (ex.perSide) {
    t += isTimerExercise(ex)
      ? `　｜　左右各${ex.target}秒（共${ex.target * 2}秒，中途自动提示换边）`
      : `　｜　左右各${ex.target}次`;
  }
  return t;
}
