// 由 scripts/build-loads.mjs 生成，不要手改。数据源是 loads/<name>/load.json。
// 纯数据：cloud-policy.js 在 Node 里也要能 import 它。
export const LOADS = {
  "capture": {
    "name": "capture",
    "title": "播放录制",
    "description": "把页面播放器交给 <video> 的音视频字节（MSE）分段交给沙箱合成文件：浏览器能播的就能拿到。不碰站点接口和签名，不读 Cookie；有 DRM 的不录。",
    "version": "1.0.0+8bc837",
    "hosts": "task",
    "waitFor": "",
    "files": [
      "loads/capture/agent.js"
    ],
    "limits": {
      "payloadMax": 4096,
      "timeoutMs": 60000,
      "timeoutMaxMs": 120000
    },
    "actions": {
      "read": [
        "capture.status",
        "capture.start",
        "capture.seek",
        "capture.pull",
        "capture.stop"
      ],
      "write": []
    },
    "confirm": {},
    "api": 1,
    "needs": [
      "binaryOut",
      "early"
    ],
    "early": [
      "loads/capture/early.js"
    ],
    "outputs": {
      "media": {
        "sniff": "media",
        "quota": "media"
      }
    },
    "sha256": "1977dca8e8968bb8d204c38e21944617f847a421bc1defec2e07f62baa96e7ac",
    "bytes": 13365
  },
  "eda": {
    "name": "eda",
    "title": "嘉立创EDA 专业版",
    "description": "在嘉立创EDA/EasyEDA 专业版网页编辑器里调用有类型、带核对的原理图与 PCB 操作（来自 easyeda-agent 的 actions 层）。",
    "version": "1.26.1+82d64c6.0648d8",
    "hosts": [
      "pro.lceda.cn",
      "pro.easyeda.com"
    ],
    "waitFor": "_EXTAPI_ROOT_",
    "files": [
      "loads/eda/agent.js"
    ],
    "limits": {
      "payloadMax": 262144,
      "timeoutMs": 120000,
      "timeoutMaxMs": 600000
    },
    "actions": {
      "read": [
        "project.current",
        "project.find",
        "document.current",
        "document.source.get",
        "document.open",
        "document.close",
        "editor.panels",
        "view.fit",
        "view.zoom",
        "view.region",
        "selection.get",
        "board.list",
        "board.current",
        "schematic.pages.list",
        "schematic.page.open",
        "schematic.titleblock.get",
        "schematic.components.list",
        "schematic.attribute.inspect",
        "schematic.designators.list",
        "schematic.image.list",
        "schematic.text.list",
        "schematic.visible_text.bboxes",
        "schematic.wire.list",
        "schematic.geometry.read",
        "schematic.read",
        "schematic.drc.check",
        "schematic.check",
        "schematic.bridgeCheck",
        "schematic.export.netlist",
        "schematic.export.image",
        "schematic.export.bom",
        "schematic.library.search",
        "schematic.library.get_by_lcsc",
        "library.list",
        "library.common.list",
        "library.footprint.get",
        "library.symbol.get",
        "library.symbol.export_source",
        "library.device.get",
        "pcb.documents.list",
        "pcb.board.info",
        "pcb.components.list",
        "pcb.footprint.holes",
        "pcb.layers.list",
        "pcb.layers.set_current",
        "pcb.layers.visibility",
        "pcb.view.side",
        "pcb.view.filter.get",
        "pcb.silk.list",
        "pcb.image.list",
        "pcb.model3d.list",
        "pcb.nets.list",
        "pcb.net_class.list",
        "pcb.constraint.list",
        "pcb.report",
        "pcb.drc.check",
        "pcb.drc.rules",
        "pcb.config.get",
        "pcb.line.list",
        "pcb.via.list",
        "pcb.pour.list",
        "pcb.poured.list",
        "pcb.region.list",
        "pcb.fill.list",
        "pcb.outline.get",
        "pcb.origin.get",
        "pcb.snapshot",
        "pcb.route.auto.status",
        "pcb.export.dsn",
        "pcb.export.gerber",
        "pcb.export.placement",
        "pcb.export.3d",
        "pcb.export.3d_shell"
      ],
      "write": [
        "project.create",
        "project.open",
        "board.create",
        "board.new",
        "board.new_pcb",
        "board.rename",
        "board.copy",
        "board.rebind",
        "schematic.rename",
        "schematic.page.create",
        "schematic.page.rename",
        "schematic.titleblock.modify",
        "schematic.component.place",
        "schematic.component.modify",
        "schematic.component.delete",
        "schematic.component.replace",
        "schematic.component.resolve_lcsc",
        "schematic.rebind.footprint",
        "schematic.rebind.symbol",
        "schematic.attribute.move",
        "schematic.text.create",
        "schematic.text.move",
        "schematic.group.move",
        "schematic.primitives.delete",
        "schematic.wire.create",
        "schematic.netflag.create",
        "schematic.power.connect_pin",
        "schematic.pin.set_no_connect",
        "schematic.pin.disconnect",
        "schematic.image.create",
        "schematic.image.modify",
        "schematic.save",
        "library.footprint.create",
        "library.footprint.copy",
        "library.footprint.build",
        "library.footprint.region_create",
        "library.symbol.create",
        "library.symbol.build",
        "library.device.create",
        "library.model3d.create",
        "pcb.import_changes",
        "pcb.add_component",
        "pcb.component.attrs_backfill",
        "pcb.component.modify",
        "pcb.component.lock",
        "pcb.component.delete",
        "pcb.components.move",
        "pcb.components.arrange",
        "pcb.align",
        "pcb.distribute",
        "pcb.grid_snap",
        "pcb.stackup.set",
        "pcb.drc.rules.set",
        "pcb.config.set",
        "pcb.net.color.set",
        "pcb.net_class.create",
        "pcb.differential_pair.create",
        "pcb.differential_pair.delete",
        "pcb.differential_pair.rename",
        "pcb.equal_length_group.create",
        "pcb.equal_length_group.add_nets",
        "pcb.equal_length_group.delete",
        "pcb.outline.set",
        "pcb.outline.clear",
        "pcb.origin.set",
        "pcb.line.create",
        "pcb.via.create",
        "pcb.via.modify",
        "pcb.route.rip_up",
        "pcb.route.delete",
        "pcb.route.via_hop",
        "pcb.track.lock",
        "pcb.clear_routing",
        "pcb.route.auto",
        "pcb.route.auto.start",
        "pcb.route.auto.cancel",
        "pcb.import_autoroute",
        "pcb.pour.create",
        "pcb.pour.delete",
        "pcb.pour.rebuild",
        "pcb.region.create",
        "pcb.region.delete",
        "pcb.fill.create",
        "pcb.fill.delete",
        "pcb.silk.add",
        "pcb.silk.set",
        "pcb.silk.delete",
        "pcb.silk.align",
        "pcb.silk.netnames",
        "pcb.silk.label_pads",
        "pcb.silk.import_svg",
        "pcb.image.create",
        "pcb.image.modify",
        "pcb.image.delete",
        "pcb.model3d.bind",
        "pcb.model3d.set_transform",
        "pcb.beautify",
        "pcb.save"
      ]
    },
    "confirm": {
      "schematic.component.delete": "删除原理图里的元件",
      "schematic.primitives.delete": "删除原理图里的图元（导线、标识、文字等）",
      "pcb.import_changes": "把原理图的改动导入 PCB（可能增删封装和飞线）",
      "pcb.add_component": "往 PCB 上加封装",
      "pcb.component.delete": "删除 PCB 上的封装",
      "pcb.outline.set": "重画板框",
      "pcb.outline.clear": "清掉板框",
      "pcb.route.rip_up": "拆掉布线",
      "pcb.route.delete": "删除布线",
      "pcb.clear_routing": "清空全部布线",
      "pcb.route.auto": "自动布线（会整片重做走线）",
      "pcb.route.auto.start": "启动自动布线（会整片重做走线）",
      "pcb.pour.delete": "删除铺铜",
      "pcb.region.delete": "删除禁止区域",
      "pcb.fill.delete": "删除填充",
      "pcb.silk.delete": "删除 PCB 上的自由丝印文字"
    },
    "api": 1,
    "needs": [],
    "sha256": "becdc805d3af4ad98d7eb8bed3150f7a510179daad7ab1edcf2f56e8614fddb7",
    "bytes": 1077789
  },
  "flow": {
    "name": "flow",
    "title": "Google Flow 生图生视频",
    "description": "在用户自己登录的 Google Flow（flow.google.com）项目页里读状态、标出要点的按钮、认出生成结果（提交后页面上新出现的图片、视频，不依赖 Flow 的接口名和链接格式），并把它的字节交给服务器：图片用页面自己的 fetch，视频用 Flow 自己的「Download media」（留下它生成的文件，不存到用户磁盘）。只读：填写、点击、上传由云端的 fill/click/upload 命令做（它们会自动改用真实事件），这里不代点任何东西。生成用的是用户自己的 Flow 额度。",
    "version": "1.3.0+c9ccdb",
    "hosts": [
      "flow.google.com"
    ],
    "waitFor": "",
    "files": [
      "loads/flow/agent.js"
    ],
    "limits": {
      "payloadMax": 4096,
      "timeoutMs": 60000,
      "timeoutMaxMs": 90000
    },
    "actions": {
      "read": [
        "flow.state",
        "flow.option",
        "flow.blocker",
        "flow.baseline",
        "flow.result",
        "flow.download",
        "flow.fetch"
      ],
      "write": []
    },
    "confirm": {},
    "api": 1,
    "needs": [
      "binaryOut",
      "frames"
    ],
    "outputs": {
      "media": {
        "sniff": "media",
        "quota": "media"
      }
    },
    "sha256": "f5127febe8f08ef44cac14d167d94363f19c00844a2a74a2bd941888bf534ff8",
    "bytes": 24525
  },
  "media": {
    "name": "media",
    "title": "视频情报探针",
    "description": "在抖音、小红书、B站、YouTube 的视频页和列表页读出结构化元数据、互动数据、CDN 音视频直链、平台字幕与 AI 章节、雪碧图、评论，并能在页面的 <video> 上原位截帧。只读，不点赞不关注。",
    "version": "1.0.0+a6380d",
    "hosts": [
      "douyin.com",
      "xiaohongshu.com",
      "bilibili.com",
      "youtube.com"
    ],
    "waitFor": "",
    "files": [
      "loads/media/agent.js"
    ],
    "limits": {
      "payloadMax": 65536,
      "timeoutMs": 60000,
      "timeoutMaxMs": 180000
    },
    "actions": {
      "read": [
        "media.inspect",
        "media.comments",
        "media.list",
        "media.capture_frames"
      ],
      "write": []
    },
    "confirm": {},
    "netHook": true,
    "api": 1,
    "needs": [
      "netHook"
    ],
    "sha256": "dfa6b559cba332efd64fee874501dcdc326e2c3bc616daf28df9d6ca5dbfb23c",
    "bytes": 73799
  }
};
