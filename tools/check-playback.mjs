// Render the offline handoff using the browser already used by the local tests.
// The file has no external assets. Give tests a deterministic time dial only in memory.
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { localChromium, safePage, browserTest } from '../src/tests/v03-chromium.mjs';
import { ENDING_MS } from '../src/agent/pages/meet/lens.js';

const path = new URL('../交付/鲸遇-v0.3.0-镜片回放.html', import.meta.url);
test('P01–P12 本地镜片回放，双尺寸顺序、可读性、无字回游与重播控件', browserTest, async (t) => {
  const html = await readFile(path, 'utf8');
  assert.equal(html.split('choose(11);').length, 2);
  assert.doesNotMatch(html, /\/Users\/|t3-thread:|Bearer [\w.-]{20,}|BEGIN PRIVATE KEY/);
  const browser = await localChromium(t);
  const page = await safePage(t, browser, 'https://unused.invalid');
  const opened = [];
  page.on('request', (r) => opened.push(r.resourceType()));
  const probe = `
  const chip=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
  window.framesAt=(height,scene,elapsed)=>{
    cancelAnimationFrame(animation);
    c.height=height; index=scene;
    const calls=[];
    const original=ctx.fillText;
    ctx.fillText=function(text,x,y,...args){
      chip.clearRect(0,0,1,1);
      chip.fillStyle=ctx.fillStyle;chip.globalAlpha=ctx.globalAlpha;
      chip.fillRect(0,0,1,1);
      const color=chip.getImageData(0,0,1,1).data;
      if(String(text).trim())calls.push({text:String(text),x,y,luminance:color[1]*color[3]/255});
      original.call(ctx,text,x,y,...args);
    };
    try { draw(elapsed) } finally {ctx.fillText=original}
    const pixels=ctx.getImageData(0,0,480,height).data;
    let bright=0;
    for(let i=0;i<pixels.length;i+=4)if(pixels[i+3]&&pixels[i+1]>100)bright++;
    return {labels:calls.map(item=>item.text).join(''),calls,bright};
  };
  choose(11);`;
  await page.setContent(html.replace('choose(11);', () => probe));
  for (const width of [728, 375]) {
    await page.setViewport({ width, height: 640 });
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    await page.click('#pages button:nth-child(1)');
    await page.click('#pause');
    assert.equal(await page.$eval('#pause', (b) => b.textContent), '继续');
    await page.click('#again');
    assert.equal(await page.$eval('#pause', (b) => b.textContent), '暂停');
    await page.click('#height');
    assert.equal(await page.$eval('canvas', (c) => c.height), width === 728 ? 168 : 352);
    await page.click('#pages button:nth-child(12)');
    assert.equal(await page.$$eval('nav button', (b) => b.length), 12);
    assert.equal(await page.$eval('nav button[aria-pressed=true] b', (b) => b.textContent), '12');
  }
  const timepoints = [
    0, 80, 400, 910, 1200, 1680, 1800, 1990, 2190, 2690, 3400, 4100, 4670, 5200, 6800, 9500,
  ];
  let seen = 0;
  for (const height of [352, 168]) {
    for (let index = 0; index < 12; index++) {
      const results = await page.evaluate(
        ({ index, height, times }) => times.map((ms) => framesAt(height, index, ms)),
        { index, height, times: timepoints },
      );
      for (const [k, result] of results.entries()) {
        const ms = timepoints[k],
          label = 'P' + (index + 1) + ' at ' + height + '/' + ms;
        seen++;
        assert.doesNotMatch(
          result.labels,
          /公开样本|测试数据|模拟|同频演示|开发版|模型未确认|Gemini|MiniMax|小屿|Demo/i,
          label,
        );
        assert.ok(
          result.calls.every((it) => it.x >= 0 && it.y >= 0 && it.x <= 480 && it.y <= height),
          label,
        );
        if (index > 0) assert.ok(result.bright > 15, label + ' 应看见像素画面');
        if (index === 0 && ms < 2000) assert.doesNotMatch(result.labels, /大海|心动的人/, label);
        if (index === 0 && ms === 2690) {
          assert.match(result.labels, /我游过大海，找到了你。/, label);
          assert.doesNotMatch(result.labels, /心动的人/, label);
        }
        if (index === 0 && ms === 4100)
          assert.match(result.labels, /我游过大海，找到了你。一起去找让你心动的人吧。/, label);
        if (index === 1 && ms === 2690)
          assert.match(result.labels, /心动偏好已保存性别不限可在设置中修改/, label);
        if (index === 3 && ms >= 1800) {
          assert.match(
            result.labels,
            ms < 4000 ? /近 7 日/ : ms < 5900 ? /近 14 日/ : /近 30 日/,
            label,
          );
          for (const word of ['上界', '下界', '51.2', '51.6', '52.6'])
            assert.ok(result.labels.includes(word), label + ' ' + word);
        }
        if (index === 7 && ms === 2690) {
          const question = result.calls.find((it) => it.text.includes('书展'));
          const answer = result.calls.find((it) => it.text.includes('手里'));
          assert.ok(question && answer && question.luminance < answer.luminance, label + ' 问题淡显');
        }
        if (index === 10) assert.match(result.labels, /同意.*婉拒/, label);
        if (index === 11 && ms < ENDING_MS) assert.equal(result.labels, '', label);
        if (index === 11 && ms > ENDING_MS) assert.match(result.labels, /向海而歌/, label);
      }
    }
    const checks = await page.evaluate(
      ({ height, end }) => [framesAt(height, 11, end - 1).labels, framesAt(height, 11, end).labels],
      { height, end: ENDING_MS },
    );
    assert.equal(checks[0], '');
    assert.match(checks[1], /向海而歌/);
  }
  assert.equal(seen, 384);
  assert.deepEqual(opened, []);
  page.checkLocal();
  t.diagnostic('384 个定时画面，收尾边界另测 4 帧，零外部请求');
});
