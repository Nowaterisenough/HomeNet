import assert from "node:assert/strict";
import test from "node:test";
import {
  markdownChanges, preferences, sections, selectReleases, startSession, tag,
} from "../src/utils/releaseNotes.ts";

const rows = [
  { version:"v0.1.10", changes:[
    {type:"fix", title:"修复离线误判"},
    {type:"performance", title:"减少资源占用"},
    {type:"documentation", title:"使用说明"},
  ]},
  { version:"0.1.9", changes:[
    {type:"feature", title:"设备详情"},
    {type:"fix", title:"修复离线误判"},
    {type:"feature", scope:"forward", title:"转发规则"},
  ]},
  {version:"v0.1.7", changes:[{type:"other",title:"内部变更"}]},
];

test("numeric tags, release boundaries, skipped numbers and repeated tags", () => {
  const source = [...rows.slice().reverse(), {...rows[0],version:"0.1.10"}, {version:"v0.1.11-rc.1"}];
  assert.deepEqual(selectReleases(source, "0.1.7", "v0.1.10").map(r=>r.version), ["v0.1.10","v0.1.9"]);
  assert.equal(selectReleases(source, "", "0.1.10").length, 1);
  assert.equal(selectReleases(source, "v0.1.10", "0.1.9").length, 0);
  assert.equal(tag("v0.1.23/other"), "");
  assert.equal(tag("01.2.3"), "");
});

test("a historical view stops at the installed build and counts published versions", () => {
  const many = Array.from({length:120}, (_, i) => ({version: "0.1."+i, changes:[]}));
  for (const before of [10,20,50,100]) {
    const group=selectReleases(many,"","v0.1.110",before);
    assert.equal(group.length,before+1);
    assert.equal(group[0].version,"v0.1.110");
    assert.equal(group.at(-1).version,"v0.1."+(110-before));
  }
});

test("group by category, keep newest text, promote relevant scopes, keep breaking changes visible", () => {
  const groups=sections(selectReleases(rows,"0.1.7","0.1.10"), ["forward"]);
  assert.deepEqual(groups.map(g=>g.label),["新功能","性能改进","错误修复","文档"]);
  assert.equal(groups[0].items[0].title,"转发规则");
  assert.equal(groups[2].items.length,1);
  assert.equal(groups[2].items[0].version,"v0.1.10");
  assert.equal(groups[3].secondary,true);
  assert.equal(sections([{version:"v0.1.7",changes:[{type:"other",title:"迁移",breaking:true}]}])[0].secondary,false);
});

test("legacy Markdown strips install and commit boilerplate without truncation", () => {
  const long = "一".repeat(800);
  const md = "## 功能\n- feat(ui): 支持分组\n## 修复\n- "+long+"\n### 安装\n- 下载\n## CI / 构建\n- 维护";
  const changes=markdownChanges(md);
  assert.equal(changes.length,3);
  assert.deepEqual(changes.map(c=>c.type),["feature","fix","other"]);
  assert.equal(changes[1].title,long);
  assert.equal(changes[0].scope,"ui");
  assert.equal(sections([{version:"v0.1.1",changes:[],notes:"## Bug Fixes\n- <img src=x>"}])[0].items[0].title,"<img src=x>");
});

test("first run, app update confirmation, external upgrade, same version and quiet day", () => {
  const run=(last, when="before", confirmed="", quiet=false) => startSession(last, "0.1.10", "0.1.7", confirmed, when, quiet);
  assert.equal(run("").show,false);
  assert.equal(run("0.1.7","before","v0.1.10").show,false);
  assert.equal(run("0.1.7","after","v0.1.10").show,true);
  assert.equal(run("0.1.7").show,true);
  assert.deepEqual(run("v0.1.10"),{after:"v0.1.7",show:false});
  assert.deepEqual(run("0.1.12"),{after:"",show:false});
  assert.equal(run("0.1.7","after","",true).show,false);
  assert.equal(run("0.1.7","off").show,false);
  assert.deepEqual(preferences({interval:"bad",channel:"oops",when:"none",autoDownload:"true"}),preferences());
});
