/* eslint-disable no-console -- 生成夹具的 CLI 脚本，输出是预期行为 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * 生成仓库合成测试 PDF 夹具（零外部依赖，不包含任何真实课件内容）：
 * 1. `fixtures/lecture.pdf`：3 页英文 ASCII 短文（Type1 Helvetica）
 * 2. `fixtures/08_storage.pdf`：5 页中文合成短文（Type0 `/SimSunTest` + ToUnicode CMap，验证多页中文换行保留与无书签大纲均匀抽样）
 *
 * 用法：node scripts/make-fixture-pdf.mjs
 */

function serializePdf(objects) {
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return pdf;
}

function buildLecturePdf() {
  const pages = [
    [
      "Machine Learning Lecture 1",
      "Supervised learning uses labeled training data.",
      "A model maps inputs to predicted outputs.",
    ],
    [
      "Gradient Descent",
      "Gradient descent updates parameters in the direction of the negative gradient.",
      "The learning rate controls the step size.",
    ],
    [
      "Regularization",
      "Regularization reduces overfitting by penalizing large weights.",
      "Validation data is used to tune hyperparameters.",
    ],
  ];

  const objects = [];
  const pageObjectIds = [3, 5, 7];
  const contentObjectIds = [4, 6, 8];

  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(
    `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
  );

  pages.forEach((lines, index) => {
    const contentId = contentObjectIds[index];
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 9 0 R >> >> >>`,
    );
    const text = [
      "BT",
      "/F1 14 Tf",
      "72 720 Td",
      ...lines.flatMap((line, lineIndex) => [
        lineIndex === 0 ? "" : "0 -24 Td",
        `(${line.replace(/([()\\])/g, "\\$1")}) Tj`,
      ]),
      "ET",
    ]
      .filter(Boolean)
      .join("\n");
    objects.push(`<< /Length ${Buffer.byteLength(text, "ascii")} >>\nstream\n${text}\nendstream`);
  });

  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  return serializePdf(objects);
}

function buildStoragePdf() {
  const pages = [
    [
      "第八节 文件系统与磁盘组织",
      "文件系统负责将底层块设备的物理扇区抽象为具有层级关系的命名文件与目录树结构，向应用程序提供统一的创建、打开、读取、写入、定位与关闭接口。",
      "为了高效管理大容量非易失性存储介质，经典卷布局通常将磁盘分区划分为引导控制块、超级块、索引节点位图、数据块位图、索引节点表以及数据块区六个连续区域。",
      "引导控制块位于卷首扇区，保存操作系统内核加载所需的引导程序代码；若该分区不包含可启动操作系统，该区域可留空以保持布局兼容。",
      "超级块是整卷全局元数据的核心，记录文件系统魔数、逻辑块大小、总块数、空闲数据块计数、空闲索引节点计数以及最近挂载与检查时间戳。",
      "挂载分区时内核首先读取超级块并校验魔数与校验和，一旦发现上次卸载未完成正常同步标志，便触发一致性恢复流程。",
      "每个文件由卷内唯一的索引节点编号标识，索引节点内部存放属主权限、文件字节长度、访问修改时间戳与物理数据块指针，而不存放文件名本身。",
      "目录本质上是一种特殊类型的文件，其数据块内按顺序或哈希树组织目录项，每条目录项仅记录人类可读的文件名到对应索引节点编号的映射。",
      "正因为文件名与元数据解耦，多个不同目录下的硬链接可以安全指向同一个索引节点，只有当硬链接引用计数归零且无进程打开该文件时才释放磁盘空间。",
    ],
    [
      "空闲空间管理与磁盘块分配策略",
      "操作系统在创建新文件或追加写入时，必须快速定位空闲块并在文件截断或删除时将块归还空闲池，不同分配策略在顺序吞吐与空间利用率之间存在显著权衡。",
      "连续分配要求每个文件在磁盘上占据一段物理地址严格递增的连续块区间，磁头只需一次寻道即可完成大块顺序读写，元数据也仅需记录起始块号与块长度。",
      "但连续分配长期运行后会产生严重的外部碎片，剩余空闲空间被切割成大量无法容纳大文件的小空洞，且文件尾部动态扩容往往被迫整段搬移。",
      "链接分配通过在每个数据块末尾预留指针字段将离散磁盘块串成单向链表，彻底消除了外部碎片，任何空闲块都可随时追加到文件末尾。",
      "然而纯链表结构导致随机定位第 K 个逻辑块必须从首块开始执行 K 次磁盘读取，且一旦中间某个块指针损坏就会丢失后续全部数据。",
      "文件分配表方案把散落在各数据块内的链表指针集中抽取到卷头部的独立表中并常驻内核内存，从而将随机寻址过程中的多次慢速磁盘遍历转化为内存查表。",
      "位图管理则利用连续字节中的每一个二进制比特对应一个物理块的使用状态，配合处理器位扫描指令能够迅速找到首个空闲块或连续空闲簇。",
      "现代区段文件系统采用起始物理块号、连续块数量与逻辑块偏移构成的三元组描述一段连续存储区，兼顾连续分配的高吞吐与极小的元数据体积。",
    ],
    [
      "多级混合索引节点与大文件寻址",
      "为了同时兼顾海量小文件的低延迟访问与超大文件的容量上限，经典类 Unix 文件系统在索引节点中设计了非对称的多级混合块指针结构。",
      "索引节点头部通常直接内嵌十二个直接块指针，对于不超过几十千字节的常见配置文件、源码或短日志，无需读取任何额外索引块即可直达数据。",
      "当文件体积超出直接指针覆盖范围时，系统启用一级间接块指针，该指针指向一个专门填满物理块号的索引块，按四字节块号与四千字节块大小可多寻址一千零二十四块。",
      "若文件继续增长，二级间接块指针指向一个目录级索引块，其中每一项再指向一个底层块号页，使可寻址空间呈平方级扩展到数吉字节。",
      "三级间接块在此基础上再增加一层间接映射，足以覆盖太字节级别的归档镜像与科学计算数据集，而小文件完全不承担深层树形开销。",
      "路径名解析过程从根目录索引节点或进程当前工作目录出发，逐分量读取目录内容查找匹配的目录项以获得下一跳索引节点号。",
      "为了避免每次打开深层路径都重复触发多次目录块读盘，内核在内存中维护目录项高速缓存，缓存近期解析过的父目录与子名称映射关系。",
      "软链接又称符号链接，它拥有独立的索引节点并在数据区存放目标路径字符串，跨分区引用灵活但目标被删除后会留下悬空链接。",
    ],
    [
      "内核页缓存、延迟写与掉电崩溃风险",
      "磁盘机械寻道与闪存擦写延迟远高于主存访问，因此现代操作系统将空闲物理内存广泛用作统一页缓存，透明加速文件读写与内存映射操作。",
      "当进程发起系统调用读取文件区间时，虚拟文件系统先按文件对象与页偏移检索页缓存基数树，命中时直接将数据拷贝至用户态缓冲区。",
      "未命中缓存时内核分配物理页并发起块层异步预读，利用空间局部性提前将相邻后续逻辑块一并装入缓存以摊薄单次输入输出开销。",
      "写入路径默认采用回写式延迟写策略：内核把新数据写入缓存页并将其标记为脏页后立即向用户进程返回成功，后台刷新线程按脏页比例或超时周期批量落盘。",
      "延迟写能够吸收同一热块的频繁重复修改，并让电梯调度器按物理扇区顺序合并相邻请求，大幅提升整体随机写吞吐量。",
      "但创建一个带数据的新文件往往需要横跨更新索引节点位图、数据块位图、索引节点表、父目录数据块以及文件自身数据块等多个物理位置。",
      "磁盘硬件只能保证单个扇区级别的原子写，若在这组关联写操作中途遭遇意外断电或内核恐慌，磁盘上的持久状态就会陷入逻辑矛盾。",
      "典型不一致故障包括已被目录项引用的索引节点在位图中仍标为空闲导致多文件共享覆盖，或者未被引用的孤儿块长期占据已分配位造成永久空间泄漏。",
    ],
    [
      "预写式日志模式对比与写时复制小结",
      "传统离线文件系统检查器必须在每次非正常关机后全盘遍历位图、索引节点与目录树来核对引用计数，在数太字节大容量卷上耗时可达数十分钟。",
      "日志文件系统借鉴数据库预写式日志思想，在磁盘上划分固定大小的环形日志区，所有跨块修改先组装为事务顺序追加写入日志，写入提交块后才算事务生效。",
      "一旦确认事务提交落盘，后台检查点流程再把变更写回文件系统原有位置并推进日志尾指针；即使中途崩溃，重启时也只需在几秒内重放活动日志事务。",
      "全数据日志模式将元数据与用户文件数据全部写进日志区，提供最严密的数据与结构一致性，但每份业务数据都要写盘两次，顺序大文件吞吐折损明显。",
      "元数据有序日志模式是主流默认方案：它只把元数据放进日志，但严格约束新写入的文件数据块必须在引用它的元数据事务提交前完成刷盘，杜绝暴露旧块陈旧隐私内容。",
      "写时复制文件系统则完全摒弃原地修改，任何数据页或索引页变更都会分配新空闲块写入，并自底向上更新祖先指针，最终通过双超级块原子切换根指针生效。",
      "写时复制天然支持零拷贝瞬间快照与端到端块级校验和，能够主动检测静默比特翻转，但在高强度随机小块覆写场景下需要配合后台碎片整理抑制写入放大。",
      "本章围绕存储持久性主线串联了磁盘卷结构、区段分配、多级索引、页缓存与崩溃一致性五大模块，是理解数据库存储引擎与分布式对象存储的重要基石。",
    ],
  ];

  const uniqueChars = [...new Set(pages.flat().join(""))].sort(
    (a, b) => a.charCodeAt(0) - b.charCodeAt(0),
  );
  const cidByChar = new Map(
    uniqueChars.map((ch, idx) => [ch, (idx + 1).toString(16).padStart(4, "0").toUpperCase()]),
  );

  const bfBlocks = [];
  for (let start = 0; start < uniqueChars.length; start += 100) {
    const slice = uniqueChars.slice(start, start + 100);
    const entries = slice.map((ch) => {
      const cid = cidByChar.get(ch);
      const ucs = ch.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase();
      return `<${cid}> <${ucs}>`;
    });
    bfBlocks.push(`${slice.length} beginbfchar\n${entries.join("\n")}\nendbfchar`);
  }

  const cmap = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    ...bfBlocks,
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ].join("\n");

  const pageObjectIds = pages.map((_, idx) => 8 + idx * 2);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /FontDescriptor /FontName /SimSunTest /Flags 4 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>",
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /SimSunTest /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 /FontDescriptor 3 0 R >>",
    `<< /Length ${Buffer.byteLength(cmap, "ascii")} >>\nstream\n${cmap}\nendstream`,
    "<< /Type /Font /Subtype /Type0 /BaseFont /SimSunTest /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>",
  ];

  pages.forEach((lines, idx) => {
    const contentId = 7 + idx * 2;
    const encodedLines = lines.map((line, lineIdx) => {
      const hex = [...line].map((ch) => cidByChar.get(ch)).join("");
      return lineIdx === 0 ? `<${hex}> Tj` : `T* <${hex}> Tj`;
    });
    const stream = ["BT", "/F1 11 Tf", "40 770 Td", "20 TL", ...encodedLines, "ET"].join("\n");
    objects.push(`<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}\nendstream`);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 6 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
  });

  return serializePdf(objects);
}

const lectureTarget = fileURLToPath(new URL("../fixtures/lecture.pdf", import.meta.url));
const lecturePdf = buildLecturePdf();
writeFileSync(lectureTarget, lecturePdf, "ascii");
console.log(`wrote ${lectureTarget} (${lecturePdf.length} bytes)`);

const storageTarget = fileURLToPath(new URL("../fixtures/08_storage.pdf", import.meta.url));
const storagePdf = buildStoragePdf();
writeFileSync(storageTarget, storagePdf, "ascii");
console.log(`wrote ${storageTarget} (${storagePdf.length} bytes)`);
