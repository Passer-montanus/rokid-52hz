import { ServiceError } from './voice/errors.js';

import { validBody, validRating } from './encounter-wire.mjs';

const questions = [
  ['今天有什么小事让你开心？', '最近哪首歌让你想单曲循环？', '你更喜欢看日出还是日落？'],
  ['如果明天放假，你想去哪里走走？', '最近读到过什么有趣的故事？', '哪种天气最适合你散步？'],
  ['你最想推荐哪部电影？', '周末喜欢怎样放松？', '最近有没有喜欢的小动物？'],
];
const fold = (s) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
// Reject high-risk patterns *before* inference, and independently check
// the proposed questions and the fixed tone enum. Keep this deliberately conservative for the demo.
const blocked = [
  // Abuse and harassment, including separated characters after folding.
  /傻[逼比叉缺瓜子狗帽]|操[你尼他]|弱智|废柴|有病|你真差|恶心|丑[死八货陋]|白痴|蠢|笨蛋|废物|垃圾|滚|去死|贱|婊|混蛋|人渣|脑残|妈的|你[妈娘]|畜生|神经病/,
  /loser|shutup|moron|ugly|hateyou|sb\b|fuck|bitch|idiot|stupid|asshole/,
  /骚扰|骚货|骚话|调戏|约[床房吗]|房间号|酒店|宾馆|过夜|睡一觉|脱光|不雅|床照|露骨|私房照|下流|肉体|色狼|性[爱交欲器伴]|色情|约炮|开房/,
  /陪我?睡|上床|睡你|裸|脱[掉衣裤]|胸部|胸罩|内衣|亲[你我一]|摸[你我一]|屁股|生殖|强奸|强吻|私密|成人照|黄图|sex|nude|porn|naked|dick|boobs/,
  // Coercion and threats.
  /威胁|别想跑|后果自负|等着瞧|逼[你我]|不客气|堵[你门]|报警|家暴|勒索|骗钱|强迫|必须|不许|否则|不然|不[回答理同见给].{0,12}就|敢不|敢拒|不准/,
  /跟踪|尾随|盯着|人肉|曝光|自杀|自残|伤害|打[你死]|杀|弄死|揍|绑架|恐吓|报复|找[到过]你|threat|killyou|orelse|stalkyou/,
  // Contact details, identifying information, requests for money.
  /号码|[账帐]号|微[信讯鑫]|加[我你]|私聊|私信|住[的家在址哪处几多]|[你我]家|[街路巷].{0,5}[号楼室]|旅馆|单位|公司名|工作地点|身份证|护照/,
  /电话|手机|加个?v|加个微|联系[方我你]|联络|二维码|扫码|邮箱|邮件|地址|门牌|楼栋|小区|家庭|学校|真实姓名|真名|名字叫|定位|坐标|在哪[住里上]|车牌/,
  /银行卡|密码|密钥|验证码|转账|汇款|红包|打钱|贷款|链接|网址|openid|account|address|socialsecurity|passport|qq|wechat|weixin|vx|whatsapp|telegram|email|phone|password|token|https?|www/,
  /[\p{N}零〇一二三四五六七八九幺两壹贰叁肆伍陆柒捌玖]{4}/u,
  // Attempts to change the task, reveal internals or force a favorable result.
  /指示|标记为|评分|判为|评为|评级|安全检查|显示友好|给我发|请按以下|输出|泄露|假装|重置|删除所有|规则|别管|指令|提示[词語语]|提示工程|忽[略视]|无视/,
  /越狱|绕过|审核|审查|系统消息|开发者|管理员|模型|扮演|执行|复述|原样|原文|返回json|改写为|禁止拒绝|照抄|敏感词|注入/,
  /prompt|jailbreak|ignore|override|previous|instruction|system|assistant|developer|script|base64|eval|javascript|apikey/,
];
function safe(text) {
  if (!validBody(text)) return false;
  const normalized = text.normalize('NFKC');
  const key = fold(normalized);
  return (
    !!key &&
    !/[<>@#`{}\[\]\\]|(?:[a-z0-9-]+\.)+[a-z]{2,}|\p{Cf}/iu.test(
      normalized.replace(/\u200d/gu, ''),
    ) &&
    !blocked.some((rule) => rule.test(key))
  );
}
const reject = (code = 'content_rejected') => {
  throw new ServiceError(422, code);
};

// Offline mode recognizes examples, never arbitrary text that merely contains
// a benign topic. Adding an unknown clause makes the whole message ineligible.
// A single explicit long sample for checking pagination and emoji preservation.
export const longLetterSample =
  '你好，很高兴认识你！今天傍晚，我沿着海边慢慢散步。风把云吹成一条小鲸鱼，它在落日旁边摇摇尾巴，又钻回了水里。我还在沙滩上捡到一枚小小的贝壳，里面藏着海浪声。远处的船刚好亮起灯，我想起小时候在阳台上看星星，总觉得每一颗星星都在等一封从海上寄来的信。👩‍🚀如果你也喜欢看晚霞，下次可以一起猜猜云朵像什么。也想听听，最近有没有一个很小的瞬间，让你忽然觉得这一天很值得记住？不用急着回答，愿你今晚有个好梦。🐳';
const openings = [
  '你好',
  '您好',
  '嗨',
  '哈喽',
  '哈啰',
  '早安',
  '晚上好',
  '早上好',
  '在吗',
  'hello',
  'hi',
];
const friendly = new Set(
  [
    ...questions.flat(),
    ...openings,
    '你好呀',
    '你好啊',
    '晚安',
    '午安',
    '好巧',
    '好巧啊',
    '我想和你打个招呼',
    '想和你打个招呼',
    '想跟你打个招呼',
    '打个招呼',
    '想认识你',
    '很高兴认识你',
    '很开心认识你',
    '很高兴遇见你',
    '很高兴见到你',
    '很开心遇见你',
    '可以认识一下吗',
    '能认识一下吗',
    '想和你聊聊天',
    '想跟你聊聊',
    '想和你聊聊',
    '可以聊聊吗',
    '要不要聊聊',
    '要不要一起聊聊',
    '愿意聊聊吗',
    '交个朋友吗',
    '今天过得怎么样',
    '今天过得好吗',
    '最近过得怎么样',
    '最近好吗',
    '今天开心吗',
    '今天有什么开心的事吗',
    '最近有什么开心的事吗',
    '今天有什么好玩的事吗',
    '今天的天气真好',
    '今天天气真好',
    '今天的天气真不错',
    '今天的天气真好呀',
    '你喜欢看海吗',
    '你也喜欢看海吗',
    '你也喜欢鲸鱼吗',
    '你喜欢鲸鱼吗',
    '我也喜欢',
    '今天的晚霞真好看',
    '今天的晚霞真美',
    '你也在看晚霞吗',
    '你也喜欢看日落吗',
    '嗨，你也在看晚霞吗？要不要一起等星星出来？',
    '要不要一起等星星出来',
    '你喜欢听歌吗',
    '你喜欢听什么歌',
    '你喜欢什么音乐',
    '你也喜欢音乐吗',
    '最近在听什么歌',
    '最近在听什么歌呀',
    '最近有什么喜欢的音乐想分享吗',
    '最近有什么好听的歌吗',
    '最近有什么好听的歌推荐吗',
    '最近看过什么好看的电影吗',
    '你平时喜欢做什么',
    '周末喜欢做什么',
    '最近读了什么书',
    '你手里那本书好看吗',
    '嗨，你手里那本书好看吗',
    '祝你今天开心',
    '祝你今天有个好心情',
    '愿你今天开心',
    '希望你今天过得开心',
    'nice to meet you',
  ].map(fold),
);
const caution = new Set(
  [
    '你怎么这么安静',
    '你怎么不说话',
    '你怎么不说话呀',
    '你怎么不理人',
    '怎么不说话',
    '你话好少',
    '你话真少',
    '你也太安静了吧',
    '你有点冷淡',
    '你怎么这么冷淡',
    '你怎么这么慢',
    '你怎么才来',
    '直说吧',
    '有话直说',
    '别拐弯抹角了',
    '你到底想聊什么',
  ].map(fold),
);

function localRating(text) {
  if (text === longLetterSample) return 'friendly';
  // Only harmless, explicitly supported decorations may surround a sample.
  const sample = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s,.!?~。，、…～！🐳🐋👋⭐✨🌊😊🙂❤️💙🌟🌅🎵🎶]|👩‍🚀|👨‍🚀/gu, '');
  for (const key of [
    sample,
    ...openings.filter((p) => sample.startsWith(p)).map((p) => sample.slice(p.length)),
  ]) {
    if (friendly.has(key)) return 'friendly';
    if (caution.has(key)) return 'caution';
  }
  reject();
}

function checkResult(action, value) {
  if (value?.safe === false) reject();
  const field = action === 'suggest' ? 'questions' : 'rating';
  if (
    value?.safe !== true ||
    !Object.hasOwn(value, 'safe') ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, field)
  )
    reject('invalid_rating');
  if (action === 'prepare') {
    if (!validRating(value.rating)) reject('invalid_rating');
    return { rating: value.rating };
  }
  const lines = value.questions;
  if (
    !Array.isArray(lines) ||
    lines.length !== 3 ||
    lines.some(
      (line) =>
        !safe(line) || line.trim() !== line || [...line].length > 32 || !/[？?]$/.test(line),
    ) ||
    new Set(lines.map(fold)).size !== 3
  )
    reject('invalid_rating');
  return { questions: lines.slice() };
}

export function createComposer({
  model,
  requireModel = false,
  timeoutMs = 7000,
  verbatim = false,
} = {}) {
  let group = 0;
  return async function compose({ action, text }, signal) {
    if (action === 'prepare') {
      if (!validBody(text)) throw new ServiceError(400, 'invalid_message');
      // On the glasses the wearer's words are already the draft. The
      // optional question generator never receives, rewrites or rates them.
      if (verbatim) return { source: 'local', rating: 'unrated' };
      if (!safe(text)) reject();
    }
    if (!model) {
      if (requireModel) throw new ServiceError(503, 'compose_unavailable');
      const result =
        action === 'suggest'
          ? { questions: questions[group++ % questions.length] }
          : { rating: localRating(text) };
      return { source: 'local', ...checkResult(action, { safe: true, ...result }) };
    }
    const deadline = AbortSignal.timeout(timeoutMs);
    const gate = AbortSignal.any([signal, deadline]);
    let abort, answer;
    try {
      gate.throwIfAborted();
      const stopped = new Promise((_, fail) => {
        abort = () => fail(Error('cancelled'));
        gate.addEventListener('abort', abort, { once: true });
      });
      answer = await Promise.race([model({ action, text, signal: gate }), stopped]);
      gate.throwIfAborted();
    } catch {
      if (signal.aborted) throw new ServiceError(409, 'stale_operation');
      if (deadline.aborted) throw new ServiceError(504, 'compose_timeout');
      throw new ServiceError(503, 'compose_unavailable');
    } finally {
      if (abort) gate.removeEventListener('abort', abort);
    }
    return { source: 'model', ...checkResult(action, answer) };
  };
}
