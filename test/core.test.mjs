import assert from 'node:assert/strict';
import {
  SB_CLOSED_HIDE_REGEX,
  SB_STREAM_HIDE_REGEX,
  SLOWBURN_CLOSED_HIDE_REGEX,
  SLOWBURN_STREAM_HIDE_REGEX,
  applyTurnUpdates,
  buildPromptPayload,
  compareSemver,
  createDefaultRulePresets,
  getActiveRulePreset,
  getMessageSnapshot,
  mergeCharacterInChars,
  normalizeRulePresets,
  parseSlowBurnBlock,
  recomputeFollowingSnapshots,
  resolveCharacterName,
  stageFromScore,
  stripOuterSlowBurnWrapper,
  stripSlowBurnTags,
} from '../core.js';

function regexFromConstant(source) {
  const lastSlash = source.lastIndexOf('/');
  return new RegExp(source.slice(1, lastSlash), source.slice(lastSlash + 1));
}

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

assert.ok(compareSemver('1.1.1', '1.1.0') > 0);
assert.equal(compareSemver('1.1.1', 'v1.1.1'), 0);
assert.ok(compareSemver('1.0.9', '1.1.0') < 0);

// 2. Primary <slowburn>: full 7-field, fullwidth pipes, /1000 suffix, shorthand
//    (Legacy <sb> pipe-only parsing is covered separately below.)
const story = `她轻轻点点头，把伞递了过来。`;
const reply = `${story}

<slowburn>
林晚 | 125.5/1000 | +3.5 | 熟悉 | 主动递伞并耐心等雨停 | 「原来他挺细心的。」 | 两人一同在屋檐下躲雨聊了些日常。
苏澄｜-5.2｜-5.2｜负向关系｜误会冲突｜真烦人｜在走廊擦肩争执。
阿宁=42.6
</slowburn>`;

const parsed = parseSlowBurnBlock(reply);
assert.equal(parsed.found, true);
assert.equal(parsed.entries.length, 3);
assert.equal(parsed.entries[0].score, 125.5);
assert.equal(parsed.entries[0].monologue, '原来他挺细心的。');
assert.equal(parsed.entries[1].score, -5.2);
assert.equal(parsed.entries[2].score, 42.6);

const legacyPipeReply = `${story}

<sb>
林晚 | 125.5/1000 | +3.5 | 熟悉 | 主动递伞并耐心等雨停 | 「原来他挺细心的。」 | 两人一同在屋檐下躲雨聊了些日常。
苏澄｜-5.2｜-5.2｜负向关系｜误会冲突｜真烦人｜在走廊擦肩争执。
</sb>`;
const legacyPipeParsed = parseSlowBurnBlock(legacyPipeReply);
assert.equal(legacyPipeParsed.found, true);
assert.equal(legacyPipeParsed.entries.length, 2);
assert.equal(legacyPipeParsed.entries[0].score, 125.5);
assert.equal(legacyPipeParsed.entries[1].score, -5.2);
assert.equal(stripSlowBurnTags(legacyPipeReply), story);

const truncated = '正文内容。\n<sb>\n林晚 | 130 | +4.5 | 熟悉';
assert.equal(parseSlowBurnBlock(truncated).found, true);
assert.equal(parseSlowBurnBlock(truncated).entries[0].score, 130);
assert.equal(stripSlowBurnTags(truncated), '正文内容。');

const truncatedSlowburn = '正文内容。\n<slowburn>\n林晚 | 130 | +4.5 | 熟悉';
assert.equal(parseSlowBurnBlock(truncatedSlowburn).found, true);
assert.equal(parseSlowBurnBlock(truncatedSlowburn).entries[0].score, 130);
assert.equal(stripSlowBurnTags(truncatedSlowburn), '正文内容。');

// Safety: never wipe a message completely blank if the tag was written at the very start unclosed
const badLeadingUnclosed = '<slowburn>\n林晚 | 130 | +4.5 | 熟悉\n正文一大段内容';
assert.equal(stripSlowBurnTags(badLeadingUnclosed), badLeadingUnclosed);
assert.equal(stripSlowBurnTags('<sb>\n林晚 | 130 | +4.5 | 熟悉\n正文一大段内容'), '<sb>\n林晚 | 130 | +4.5 | 熟悉\n正文一大段内容');

// Legacy <sb> must never use shorthand `key=value`; without pipes it is foreign data.
const legacyShorthandOnly = '<sb>\n阿宁=42.6\n</sb>';
assert.equal(parseSlowBurnBlock(legacyShorthandOnly).found, false);
assert.equal(parseSlowBurnBlock(legacyShorthandOnly).entries.length, 0);
assert.equal(stripSlowBurnTags(legacyShorthandOnly), legacyShorthandOnly);

// 3. Streaming hide regex & strip must NOT swallow story text between unclosed + closed <slowburn>
const streamRe = regexFromConstant(SLOWBURN_STREAM_HIDE_REGEX);
const closedRe = regexFromConstant(SLOWBURN_CLOSED_HIDE_REGEX);
assert.equal('A\n<slowburn>1</slowburn>\n中间正文\n<slowburn>2</slowburn>\n结尾'.replace(streamRe, ''), 'A\n\n中间正文\n\n结尾');
assert.equal('正文\n<slowburn>未闭合流式'.replace(streamRe, ''), '正文');
assert.equal('<slowburn>开头未闭合正文'.replace(streamRe, ''), '<slowburn>开头未闭合正文');
assert.equal('正文\n<slowburn>A|10\n中间正文\n<slowburn>B|20</slowburn>'.replace(streamRe, ''), '正文\n<slowburn>A|10\n中间正文\n');
assert.ok(stripSlowBurnTags('正文\n<slowburn>A|10\n中间正文\n<slowburn>B|20</slowburn>').includes('中间正文'));
assert.equal(stripSlowBurnTags('正文\n<slowburn>A|10</slowburn>\n后续\n<slowburn>未闭合尾巴'), '正文\n后续');

assert.equal('正文\n<slowburn>A|10</slowburn>\n尾'.replace(closedRe, ''), '正文\n\n尾');
assert.equal('正文\n<slowburn>流式未闭合'.replace(closedRe, ''), '正文\n<slowburn>流式未闭合');

// 3b. Foreign <sb> status bars (YAML / JSON / HTML / pipe tables) are untouched & unmatched.
const foreignSbYaml = `正文内容。
<sb>
time:
  year: 2026
  month: 11
  day: 18
  hour: 23
location: 教室
</sb>`;
const foreignSbJson = '正文内容。\n<sb>{"year": 2026, "month": 11, "day": 18, "hour": 23, "location": "教室"}</sb>';
const foreignSbHtml = '正文内容。\n<sb><div class="clock">2026-11-18 23:00</div><div class="room">教室</div></sb>';
const foreignSbPipe = '<sb>\n时间 | 2026 | 11 | 18 | 23\n</sb>';
const foreignSbDatePipe = '<sb>\n2026-11-18 | 23:00 | 教室\n</sb>';
const foreignSbYamlPipeValue = '<sb>\ntime:\n  year: 2026\nlocation: 教室 | 23\n</sb>';

for (const foreign of [foreignSbYaml, foreignSbJson, foreignSbHtml, foreignSbPipe, foreignSbDatePipe, foreignSbYamlPipeValue]) {
  const foreignParsed = parseSlowBurnBlock(foreign);
  assert.equal(foreignParsed.found, false);
  assert.equal(foreignParsed.entries.length, 0);
  assert.equal(stripSlowBurnTags(foreign), foreign);
  assert.equal(foreign.replace(streamRe, ''), foreign);
  assert.equal(foreign.replace(closedRe, ''), foreign);
}

// Backward-compatible SB_* hide export names must point at the <slowburn> regexes,
// so they too leave foreign <sb> blocks alone.
assert.equal(SB_STREAM_HIDE_REGEX, SLOWBURN_STREAM_HIDE_REGEX);
assert.equal(SB_CLOSED_HIDE_REGEX, SLOWBURN_CLOSED_HIDE_REGEX);
const sbStreamRe = regexFromConstant(SB_STREAM_HIDE_REGEX);
const sbClosedRe = regexFromConstant(SB_CLOSED_HIDE_REGEX);
assert.equal(foreignSbYaml.replace(sbStreamRe, ''), foreignSbYaml);
assert.equal(foreignSbYaml.replace(sbClosedRe, ''), foreignSbYaml);

// Legacy fallback may strip a genuine <sb> pipe block while keeping a foreign one intact.
const mixedLegacySb = `正文内容。
<sb>
林晚 | 120 | +5 | 熟悉
</sb>
<sb>
time:
  year: 2026
</sb>`;
const mixedLegacyParsed = parseSlowBurnBlock(mixedLegacySb);
assert.equal(mixedLegacyParsed.found, true);
assert.equal(mixedLegacyParsed.entries.length, 1);
assert.equal(mixedLegacyParsed.entries[0].name, '林晚');
const mixedLegacyStripped = stripSlowBurnTags(mixedLegacySb);
assert.ok(mixedLegacyStripped.includes('正文内容。'));
assert.ok(!mixedLegacyStripped.includes('林晚 | 120'));
assert.ok(mixedLegacyStripped.includes('year: 2026'));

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

// 4b. Long custom stage descriptions (>30 chars) + emoji + shorthand fullwidth/nested parens must NOT truncate
const longStage = '熟悉（表面仍维持着客套疏离的同僚关系，实际已经悄悄记住了你的所有小习惯🌙）';
const longStageReply = `正文内容。\n<sb>\n顾清寒 | 145 | +5 | ${longStage} | 深夜加班顺路同行 | 「原来她也会走神。」 | 一同加班到深夜。\n</sb>`;
const longParsed = parseSlowBurnBlock(longStageReply);
assert.equal(longParsed.entries[0].stage, longStage);
const longTurn = applyTurnUpdates({}, longParsed.entries, 2);
assert.equal(longTurn.chars['顾清寒'].stage, longStage);
const longPrompt = buildPromptPayload(longTurn.chars, { outputMode: 'detailed' });
assert.ok(longPrompt.includes(longStage));

const shorthandFull = parseSlowBurnBlock('<slowburn>\n顾清寒=145（熟悉（同僚关系））\n</slowburn>');
assert.equal(shorthandFull.entries[0].stage, '熟悉（同僚关系）');

const shorthandUnclosed = parseSlowBurnBlock('<slowburn>\n顾清寒=145（熟悉\n</slowburn>');
assert.equal(shorthandUnclosed.entries[0].stage, '熟悉');

const shorthandEmpty = parseSlowBurnBlock('<slowburn>\n顾清寒=145（）\n</slowburn>');
assert.equal(shorthandEmpty.entries[0].score, 145);

const boldNameParsed = parseSlowBurnBlock('<sb>\n**顾清寒** | 145 | +5 | 熟悉\n</sb>');
assert.equal(boldNameParsed.entries[0].name, '顾清寒');

const omittedStageTurn = applyTurnUpdates(longTurn.chars, [{ name: '顾清寒', score: 150, delta: 5, stage: '', reason: '日常', monologue: '', summary: '' }], 3);
assert.equal(omittedStageTurn.chars['顾清寒'].stage, longStage);

const omittedStdUpgrade = applyTurnUpdates(turn1.chars, [{ name: '苏澄', score: 120, delta: 10, stage: '', reason: '和解', monologue: '', summary: '' }], 2);
assert.equal(omittedStdUpgrade.chars['苏澄'].stage, '初识');

const emojiBoundaryStage = '微'.repeat(199) + '🌙多出来';
const emojiBoundaryParsed = parseSlowBurnBlock(`<sb>\n顾清寒 | 145 | +5 | ${emojiBoundaryStage}\n</sb>`);
assert.equal(Array.from(emojiBoundaryParsed.entries[0].stage).length, 200);
assert.ok(emojiBoundaryParsed.entries[0].stage.endsWith('🌙'));
const cappedPrompt = buildPromptPayload({ 顾清寒: { score: 145, stage: emojiBoundaryParsed.entries[0].stage } });
assert.ok(cappedPrompt.includes('- 顾清寒: 145/1000 | ' + '微'.repeat(80) + '\n'));

// 4c. <slowburn> shorthand hardening: colon / out-of-range / metadata keys / table & JSON noise ignored
const hardenedSlowburn = `<slowburn>
林晚 | 120 | +5 | 熟悉
阿宁=42.6
year: 2026
month: 11
day: 18
hour: 23
year = 2026
day = 18
month = 11
time = 23
hp = 99
level = 3
</slowburn>`;
const hardenedParsed = parseSlowBurnBlock(hardenedSlowburn);
assert.equal(hardenedParsed.found, true);
assert.deepEqual(hardenedParsed.entries.map((e) => e.name), ['林晚', '阿宁']);
assert.equal(hardenedParsed.entries[0].score, 120);
assert.equal(hardenedParsed.entries[1].score, 42.6);

assert.equal(parseSlowBurnBlock('<slowburn>\n阿宁＝42.6\n</slowburn>').entries[0].score, 42.6);
assert.equal(parseSlowBurnBlock('<slowburn>\n林晚：120\n苏澄: 130\n</slowburn>').entries.length, 0);

const boundsParsed = parseSlowBurnBlock('<slowburn>\n甲=1000\n乙=-200\n丙=1001\n丁=-201\n戊=2026\n</slowburn>');
assert.deepEqual(boundsParsed.entries.map((e) => e.name), ['甲', '乙']);
assert.equal(boundsParsed.entries[0].score, 1000);
assert.equal(boundsParsed.entries[1].score, -200);

const noisySlowburn = `<slowburn>
---|---:
{"year": 2026, "month": 11}
[1, 2, 3]
林晚 | 120 | +5 | 熟悉
</slowburn>`;
const noisyParsed = parseSlowBurnBlock(noisySlowburn);
assert.equal(noisyParsed.found, true);
assert.equal(noisyParsed.entries.length, 1);
assert.equal(noisyParsed.entries[0].name, '林晚');

// 4d. Coexistence: foreign <sb> YAML stays intact while <slowburn> parses & strips only ours.
const foreignStatusBlock = `<sb>
time:
  year: 2026
  month: 11
  day: 18
  hour: 23
location: 教室
</sb>`;
const coexistence = `正文内容。\n${foreignStatusBlock}\n<slowburn>\n林晚 | 120 | +5 | 熟悉\n</slowburn>`;
const coexistParsed = parseSlowBurnBlock(coexistence);
assert.equal(coexistParsed.found, true);
assert.equal(coexistParsed.entries.length, 1);
assert.equal(coexistParsed.entries[0].name, '林晚');
assert.equal(coexistParsed.entries[0].score, 120);
const coexistStripped = stripSlowBurnTags(coexistence);
assert.ok(coexistStripped.includes('正文内容。'));
assert.ok(coexistStripped.includes(foreignStatusBlock));
assert.ok(!coexistStripped.includes('<slowburn>'));
assert.ok(!coexistStripped.includes('</slowburn>'));

// Closed / trailing unclosed <slowburn> stripping keeps story content.
assert.equal(stripSlowBurnTags('正文内容。\n<slowburn>\n林晚 | 120 | +5 | 熟悉\n</slowburn>'), '正文内容。');
assert.equal(stripSlowBurnTags('正文内容。\n<slowburn>\n林晚 | 120 | +5 | 熟悉'), '正文内容。');
assert.ok(stripSlowBurnTags('正文\n<slowburn>A|10\n中间正文\n<slowburn>B|20').includes('中间正文'));

// Placeholder/stat keys and mixed foreign <sb> blocks must be rejected and left untouched.
assert.equal(parseSlowBurnBlock('<slowburn>\n角色名=120\n姓名=130\nname=140\nScore=150\n</slowburn>').entries.length, 0);
const mixedForeignSb = '正文。\n<sb>\nyear: 2026\n天气 | 22\n</sb>';
assert.equal(parseSlowBurnBlock(mixedForeignSb).found, false);
assert.equal(stripSlowBurnTags(mixedForeignSb), mixedForeignSb);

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

// 9. Selectable custom rule presets (switch, rename, add, delete, fallback)
const defaults = createDefaultRulePresets();
assert.equal(defaults.length, 2);
const withCustom = normalizeRulePresets([
  ...defaults,
  { id: 'sweet', name: '快节奏甜文', content: '<情感慢热>\n互动轻松甜一点\n</情感慢热>' },
]);
assert.equal(withCustom[2].content, '互动轻松甜一点');
assert.equal(getActiveRulePreset(withCustom, 'missing').id, 'sb_preset_full');

const fullPrompt = buildPromptPayload(turn2.chars, { rulePresets: withCustom, activeRuleId: 'sb_preset_full', outputMode: 'detailed' });
const slimPrompt = buildPromptPayload(turn2.chars, { rulePresets: withCustom, activeRuleId: 'sb_preset_slim', outputMode: 'compact' });
const sweetPrompt = buildPromptPayload(turn2.chars, { rulePresets: withCustom, activeRuleId: 'sweet', outputMode: 'detailed' });

assert.ok(fullPrompt.includes('林晚: 135.5/1000 | 熟悉'));
assert.ok(!fullPrompt.includes('主动递伞'));
assert.ok(slimPrompt.length < fullPrompt.length);
assert.ok(sweetPrompt.includes('互动轻松甜一点'));
assert.ok(!sweetPrompt.includes('<情感慢热>\n<情感慢热>'));
assert.ok(fullPrompt.includes('<slowburn>'));
assert.ok(fullPrompt.includes('</slowburn>'));
assert.ok(!fullPrompt.includes('<sb>'));
assert.ok(slimPrompt.includes('<slowburn>'));
assert.equal(stripOuterSlowBurnWrapper('<情感慢热>\n正文\n</情感慢热>'), '正文');

console.log('ALL_V117_TESTS_PASSED', {
  fullPromptChars: fullPrompt.length,
  slimPromptChars: slimPrompt.length,
});
