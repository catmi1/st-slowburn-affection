import assert from 'node:assert/strict';
import {
  SB_STREAM_HIDE_REGEX,
  applyTurnUpdates,
  buildPromptPayload,
  compareSemver,
  createDefaultFullRuleEntries,
  createDefaultSlimRuleEntries,
  getMessageSnapshot,
  mergeCharacterInChars,
  normalizeRuleEntries,
  parseSlowBurnBlock,
  recomputeFollowingSnapshots,
  resolveCharacterName,
  stageFromScore,
  stripOuterSlowBurnWrapper,
  stripSlowBurnTags,
} from '../core.js';

// 1. Stage boundaries & semver comparison
assert.equal(stageFromScore(-0.1), '负向关系');
assert.equal(stageFromScore(0), '初识');
assert.equal(stageFromScore(99.9), '初识');
assert.equal(stageFromScore(100), '熟悉');
assert.equal(stageFromScore(249.9), '熟悉');
assert.equal(stageFromScore(250), '好感');
assert.equal(stageFromScore(449.9), '好感');
assert.equal(stageFromScore(450), '暧昧');
assert.equal(stageFromScore(649.9), '暧昧');
assert.equal(stageFromScore(650), '动情');
assert.equal(stageFromScore(850), '动情');
assert.equal(stageFromScore(850.1), '爱意渐深');

assert.ok(compareSemver('1.1.0', '1.0.3') > 0);
assert.equal(compareSemver('1.1.0', 'v1.1.0'), 0);
assert.ok(compareSemver('1.0.9', '1.1.0') < 0);

// 2. Parse full 7-field, fullwidth pipes, /1000 suffix, shorthand, and truncated unclosed <sb>
const reply = `她轻轻点点头，把伞递了过来。

<sb>
林晚 | 125.5/1000 | +3.5 | 熟悉 | 主动递伞并耐心等雨停 | 「原来他挺细心的。」 | 两人一同在屋檐下躲雨聊了些日常。
苏澄｜-5.2｜-5.2｜负向关系｜误会冲突｜真烦人｜在走廊擦肩争执。
阿宁=42.6
</sb>`;

const parsed = parseSlowBurnBlock(reply);
assert.equal(parsed.found, true);
assert.equal(parsed.entries.length, 3);
assert.equal(parsed.entries[0].score, 125.5);
assert.equal(parsed.entries[0].monologue, '原来他挺细心的。');
assert.equal(parsed.entries[1].score, -5.2);
assert.equal(parsed.entries[2].score, 42.6);

const truncated = '正文内容。\n<sb>\n林晚 | 130 | +4.5 | 熟悉';
assert.equal(parseSlowBurnBlock(truncated).found, true);
assert.equal(parseSlowBurnBlock(truncated).entries[0].score, 130);
assert.equal(stripSlowBurnTags(truncated), '正文内容。');

// 3. Streaming hide regex must NOT swallow story text between two <sb> blocks
const rm = SB_STREAM_HIDE_REGEX.match(/^\/([\s\S]*)\/([a-z]*)$/);
const streamRe = new RegExp(rm[1], rm[2]);
assert.equal('A\n<sb>1</sb>\n中间正文\n<sb>2</sb>\n结尾'.replace(streamRe, ''), 'A\n\n中间正文\n\n结尾');
assert.equal('正文\n<sb>未闭合流式'.replace(streamRe, ''), '正文\n');

// 4. Hard guardrail: +10 cap, renaming bypass blocked, stage auto-correction, off-screen preserved
const turn1 = applyTurnUpdates({}, parsed.entries, 1);
const turn2 = applyTurnUpdates(
  turn1.chars,
  [
    { name: '林晚（学姐）', score: 625.5, delta: 500, stage: '初识', reason: '偷步', monologue: '不错', summary: '修路灯' },
    { name: '林晚', score: 700, delta: 74.5, stage: '爱意渐深', reason: '重复行', monologue: '不错', summary: '修路灯' },
  ],
  2
);
assert.equal(Object.keys(turn2.chars).length, 3);
assert.equal(turn2.chars['林晚'].score, 135.5);
assert.equal(turn2.chars['林晚'].delta, 10);
assert.equal(turn2.chars['林晚'].stage, '熟悉');
assert.equal(turn2.chars['苏澄'].score, -5.2);
assert.equal(turn2.chars['苏澄'].delta, 0);
assert.equal(turn2.chars['苏澄'].reason, '无');

const loverTurn = applyTurnUpdates({}, [{ name: '白露', score: 600, delta: 0, stage: '已有恋人', reason: '既有关系', monologue: '一直都在', summary: '日常' }], 1);
assert.equal(loverTurn.chars['白露'].stage, '已有恋人');

// 5. Strict swipe isolation
const msgWithSwipes = {
  is_user: false,
  swipe_id: 1,
  extra: { slowburn: { swipes: { 0: turn1 } } },
};
assert.equal(getMessageSnapshot(msgWithSwipes), null);
msgWithSwipes.swipe_id = 0;
assert.equal(getMessageSnapshot(msgWithSwipes).chars['林晚'].score, 125.5);

// 6. Multi-hop alias chain & cycle safety
assert.equal(resolveCharacterName('A', { C: { score: 10 } }, { A: 'B', B: 'C' }), 'C');
assert.equal(resolveCharacterName('X', {}, { X: 'Y', Y: 'X' }), 'X');

// 7. Cascade recompute after editing an earlier floor
const floor1 = applyTurnUpdates({}, [{ name: '林晚', score: 100, delta: 100, stage: '熟悉', reason: '初遇', monologue: 'hi', summary: 's1' }], 1);
const floor2 = applyTurnUpdates(floor1.chars, [{ name: '林晚', score: 105, delta: 5, stage: '熟悉', reason: '聊天', monologue: 'ok', summary: 's2' }], 2);
const floor3 = applyTurnUpdates(floor2.chars, [{ name: '林晚', score: 109, delta: 4, stage: '熟悉', reason: '帮忙', monologue: 'good', summary: 's3' }], 3);
const chatArr = [
  { is_user: true },
  { is_user: false, swipe_id: 0, extra: { slowburn: { swipes: { 0: floor1 } } } },
  { is_user: false, swipe_id: 0, extra: { slowburn: { swipes: { 0: floor2 } } } },
  { is_user: false, swipe_id: 0, extra: { slowburn: { swipes: { 0: floor3 } } } },
];
chatArr[1].extra.slowburn.swipes[0].chars['林晚'].score = 200;
const touched = recomputeFollowingSnapshots(chatArr, 1);
assert.deepEqual(touched, [2, 3]);
assert.equal(chatArr[2].extra.slowburn.swipes[0].chars['林晚'].score, 205);
assert.equal(chatArr[3].extra.slowburn.swipes[0].chars['林晚'].score, 209);

// 8. Alias merge
const merged = mergeCharacterInChars({ 林晚: turn2.chars['林晚'], 晚晚: { score: 140, delta: 4, stage: '熟悉', reason: '聊', monologue: '开心', summary: '聊', lastFloor: 4 } }, '晚晚', '林晚');
assert.equal(merged['林晚'].score, 140);
assert.equal(Object.keys(merged).length, 1);

// 9. Preset-style modular rule entries (add/disable/reorder/slim)
const fullEntries = createDefaultFullRuleEntries();
const slimEntries = createDefaultSlimRuleEntries();
assert.equal(fullEntries.length, 3);
assert.equal(slimEntries.length, 2);

const customEntries = normalizeRuleEntries([
  ...fullEntries.map((e, i) => (i === 0 ? { ...e, enabled: false } : e)),
  { id: 'custom1', name: '额外约束', enabled: true, content: '禁止叫外号' },
]);
const fullPrompt = buildPromptPayload(turn2.chars, { ruleEntries: fullEntries, outputMode: 'detailed' });
const slimPrompt = buildPromptPayload(turn2.chars, { ruleEntries: slimEntries, outputMode: 'compact' });
const customPrompt = buildPromptPayload(turn2.chars, { ruleEntries: customEntries, outputMode: 'detailed' });

assert.ok(fullPrompt.includes('林晚: 135.5/1000 | 熟悉'));
assert.ok(!fullPrompt.includes('主动递伞'));
assert.ok(slimPrompt.length < fullPrompt.length);
assert.ok(!customPrompt.includes('Social Penetration Theory')); // disabled entry 0 omitted!
assert.ok(customPrompt.includes('禁止叫外号'));                   // added custom entry included!

// 10. All entries disabled -> no <情感慢热> block, state + output rules preserved
const allDisabled = fullEntries.map((e) => ({ ...e, enabled: false }));
const disabledPrompt = buildPromptPayload(turn2.chars, { ruleEntries: allDisabled, outputMode: 'detailed' });
assert.ok(!disabledPrompt.includes('<情感慢热>'));
assert.ok(disabledPrompt.includes('林晚: 135.5/1000 | 熟悉'));

// 11. normalizeRuleEntries edge cases + migration wrapper stripping
const badNorm = normalizeRuleEntries([
  { id: 'x', name: 'A', enabled: 'false', content: { bad: 1 } },
  { id: 'x', name: 'B', enabled: true, content: 'ok' },
]);
assert.equal(badNorm[0].enabled, false);
assert.equal(badNorm[0].content, '');
assert.notEqual(badNorm[0].id, badNorm[1].id);
assert.equal(stripOuterSlowBurnWrapper('<情感慢热>\n规则正文\n</情感慢热>'), '规则正文');

console.log('ALL_V110_TESTS_PASSED', {
  fullPromptChars: fullPrompt.length,
  slimPromptChars: slimPrompt.length,
});
