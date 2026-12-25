// partition.mjs — 并行派发的分区与挑卡（纯函数，可测内核）。
//
// 背景（2026-12-12 并发优化）：并发 drain 的分区此前只对照「本进程 spawn 的子进程」的
// files_hint，挑卡按文件名序。三处缺口：
//   ① 分区输入不全——交互式 agent 经 feature-branch start 认领的卡、别的终端在跑的 run、
//      合并列车待整合的卡都不在分区内，编排器可与它们并行派发改动面重叠的卡；
//   ② 只看声明面——卡面 files_hint 写窄了（scope 漂移）时实际改动早已越界，分区看不见；
//   ③ 不按优先级——高优/独占卡会被低优卡持续插队（饿死）。
// 本模块只做判定，不碰 git / 队列：在途登记的采集见 inflight.mjs，调用方见 cmdDrainParallel。
// 分区口径与引水闸共用 policy.mjs 的前缀判定（完整固定前缀按段比较，裸 ** 独占）。

import { hintsOverlap } from '../policy.mjs';
import { cardOrderKey } from './queue.mjs';
import { keyLess } from './score.mjs';

/** hint 列表是否含「完全通配」项（首段即通配或未声明）：可能命中任何路径，与任何卡都相交。 */
export function isWildcardHints(hints) {
  const list = Array.isArray(hints) ? hints : [];
  if (!list.length) return true;
  return list.some((h) => {
    const first = String(h).replace(/\\/g, '/').split('/')[0];
    return first.includes('*') || first.includes('?');
  });
}

/** 卡是否独占：卡面 exclusive: true，或 files_hint 完全通配（裸 ** / 未声明）。 */
export function cardIsExclusive(meta) {
  return meta?.exclusive === true || isWildcardHints(meta?.files_hint);
}

/** 两张卡的声明面是否相交（任一方独占即相交）。用于「不许插队」判定：后车与队首是否抢同一片文件。 */
export function cardsConflict(a, b) {
  return cardIsExclusive(a) || cardIsExclusive(b) || hintsOverlap(a?.files_hint, b?.files_hint);
}

/**
 * 候选卡与一条在途登记是否冲突。在途登记的声明面（hints）与实际改动面（files——worktree 里
 * 真实的已提交 / 未提交 / 未跟踪文件）取并集：
 *   via='exclusive'  任一方独占；
 *   via='hints'      声明面相交——分区本就不该并行；
 *   via='files'      在途卡的实际改动命中候选的声明面——在途卡越出了自己的 files_hint
 *                    （scope 漂移），照样不许并行。
 * 返回 null（不冲突）或 { id, via }。
 */
export function conflictsWithEntry(card, entry) {
  // 登记项的独占判定用它自带的 exclusive（采集时算好）：cardIsExclusive 读的是卡面的 files_hint，
  // 登记项没有这个键，套用会把每条在途都当成「未声明 = 通配」
  if (cardIsExclusive(card) || entry.exclusive === true) return { id: entry.id, via: 'exclusive' };
  if (hintsOverlap(card.files_hint, entry.hints)) return { id: entry.id, via: 'hints' };
  if (entry.files?.size && hintsOverlap(card.files_hint, [...entry.files])) return { id: entry.id, via: 'files' };
  return null;
}

/**
 * 候选排序：human 卡优先（scheduling.humanSlot 语义——人的消息不排在机器活后面；humanSlot=0
 * 不分桶），桶内按 pickNextCard 同一把钥匙（priority → 评分 / 先到先跑），末位 id 保证全序稳定。
 * cards：[{ id, meta }]；返回新数组，不改入参。
 */
export function orderCandidates(cards, { humanSlot = 0 } = {}) {
  const bucket = (c) => (humanSlot > 0 && c.meta?.origin === 'human' ? 0 : 1);
  return [...cards].sort((a, b) => {
    const hb = bucket(a) - bucket(b);
    if (hb !== 0) return hb;
    const ka = cardOrderKey(a.meta);
    const kb = cardOrderKey(b.meta);
    if (keyLess(ka, kb)) return -1;
    if (keyLess(kb, ka)) return 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * 从排好序的候选里挑一张现在就能派发的，并执行「不许插队」。
 * 队首（head）= 第一个因分区冲突暂时派不出的候选。它之后的候选若与队首的声明面相交则
 * 一并等待（held）：放它出航只会延长队首的等待——独占 / 高优卡被低优卡持续插队就饿死了。
 * 与队首不相交、也不与在途冲突的候选照常填补空位（独立的工作不陪等）。
 * conflictsOf(card) → 与该卡冲突的在途登记数组（空 = 可派）。
 * 返回 { picked, head, held }：picked 为 null 表示本轮无可派。
 */
export function pickLaunchable(ordered, conflictsOf) {
  let head = null;
  const held = [];
  for (const card of ordered) {
    if (!head) {
      if (conflictsOf(card).length === 0) return { picked: card, head: null, held: [] };
      head = card;
      continue;
    }
    if (cardsConflict(head.meta, card.meta)) {
      held.push({ id: card.id, behind: head.id });
      continue;
    }
    if (conflictsOf(card).length === 0) return { picked: card, head, held };
  }
  return { picked: null, head, held };
}
