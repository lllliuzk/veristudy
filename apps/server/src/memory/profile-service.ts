import type {
  AcceptProfileProposalRequest,
  CreateProfileItemRequest,
  GlobalProfileSnapshot,
  LearnerProfileItem,
  LearnerProfileProposal,
  ProfileOverviewResponse,
  ProfileProposalListResponse,
  ProfileProposalStatus,
  UpdateProfileItemRequest,
} from "@study-agent/shared";

import type { Db } from "../db/connection.js";
import {
  countPendingProfileProposals,
  deleteProfileItem as deleteProfileItemRow,
  getProfileItem,
  getProfileProposal,
  listProfileItems,
  listProfileProposals,
  resolveProfileProposal,
  updateProfileItem as updateProfileItemRow,
  upsertProfileItem,
} from "../db/index.js";
import { conflict, notFound } from "../utils/errors.js";
import { slugifyProfileKey } from "./profile-extractor.js";

const DEFAULT_SNAPSHOT_MAX_ITEMS = 10;

const CATEGORY_LABELS: Record<LearnerProfileItem["category"], string> = {
  background: "背景",
  goal: "长期目标",
  style: "讲解偏好",
  project: "在做项目",
  constraint: "时间约束",
};

/**
 * 跨课程全局用户长期画像服务（ADR-029）。
 *
 * 单一写入路径：所有 SQL 均经 `apps/server/src/db/repositories/profile-repo.ts` 访问。
 */
export class ProfileService {
  constructor(private readonly db: Db) {}

  getOverview(): ProfileOverviewResponse {
    const items = listProfileItems(this.db, { limit: 100 });
    const proposals = listProfileProposals(this.db, { limit: 100 });
    const pendingCount = countPendingProfileProposals(this.db);
    return { items, proposals, pendingCount };
  }

  getPendingProposalCount(): number {
    return countPendingProfileProposals(this.db);
  }

  listProposals(status?: ProfileProposalStatus): ProfileProposalListResponse {
    const proposals = listProfileProposals(this.db, {
      ...(status === undefined ? {} : { status }),
      limit: 100,
    });
    return {
      proposals,
      pendingCount: countPendingProfileProposals(this.db),
    };
  }

  createItem(input: CreateProfileItemRequest): LearnerProfileItem {
    const key = slugifyProfileKey(input.key ?? input.content.slice(0, 24));
    const { item } = upsertProfileItem(this.db, {
      category: input.category,
      key,
      content: input.content.trim(),
      source: "manual",
      status: "active",
      pinned: input.pinned === true,
    });
    return item;
  }

  updateItem(id: string, patch: UpdateProfileItemRequest): LearnerProfileItem {
    const existing = getProfileItem(this.db, id);
    if (!existing) {
      throw notFound("profile_item_not_found", "画像条目不存在。");
    }
    const nextPatch: Parameters<typeof updateProfileItemRow>[2] = {};
    if (patch.category !== undefined) nextPatch.category = patch.category;
    if (patch.key !== undefined) nextPatch.key = slugifyProfileKey(patch.key);
    if (patch.content !== undefined) nextPatch.content = patch.content.trim();
    if (patch.status !== undefined) nextPatch.status = patch.status;
    if (patch.pinned !== undefined) nextPatch.pinned = patch.pinned;

    const updated = updateProfileItemRow(this.db, id, nextPatch);
    if (!updated) {
      throw notFound("profile_item_not_found", "画像条目不存在。");
    }
    return updated;
  }

  deleteItem(id: string): void {
    const deleted = deleteProfileItemRow(this.db, id);
    if (!deleted) {
      throw notFound("profile_item_not_found", "画像条目不存在。");
    }
  }

  /**
   * 采纳画像待审提案（事务内原子更新 `learner_profile_items` 并标记提案 `accepted`）。
   */
  acceptProposal(
    id: string,
    override?: AcceptProfileProposalRequest,
  ): { proposal: LearnerProfileProposal; item: LearnerProfileItem | null } {
    return this.db.transaction(() => {
      const proposal = getProfileProposal(this.db, id);
      if (!proposal) {
        throw notFound("profile_proposal_not_found", "画像提案不存在。");
      }
      if (proposal.status !== "pending") {
        throw conflict("profile_proposal_resolved", `该画像提案已处于 ${proposal.status} 状态。`);
      }

      const resolved = resolveProfileProposal(this.db, id, "accepted");
      if (!resolved) {
        throw conflict("profile_proposal_resolved", "该画像提案已被处理。");
      }

      let item: LearnerProfileItem | null = null;
      if (proposal.action === "archive") {
        if (proposal.targetItemId) {
          item = updateProfileItemRow(this.db, proposal.targetItemId, { status: "archived" });
        }
      } else {
        const content = (override?.content?.trim() || proposal.proposedContent).slice(0, 200);
        const result = upsertProfileItem(this.db, {
          category: proposal.category,
          key: proposal.key,
          content,
          source: "extracted_confirmed",
          status: "active",
          ...(override?.pinned === undefined ? {} : { pinned: override.pinned }),
          sourceSessionId: proposal.sourceSessionId,
          sourceMessageId: proposal.sourceMessageId,
        });
        item = result.item;
      }

      return { proposal: resolved, item };
    })();
  }

  rejectProposal(id: string): LearnerProfileProposal {
    const proposal = getProfileProposal(this.db, id);
    if (!proposal) {
      throw notFound("profile_proposal_not_found", "画像提案不存在。");
    }
    if (proposal.status !== "pending") {
      throw conflict("profile_proposal_resolved", `该画像提案已处于 ${proposal.status} 状态。`);
    }
    const resolved = resolveProfileProposal(this.db, id, "rejected");
    if (!resolved) {
      throw conflict("profile_proposal_resolved", "该画像提案已被处理。");
    }
    return resolved;
  }

  /**
   * 构造供 `ContextBuilder` 注入末条 user 前置块的跨课程全局画像快照（ADR-029）。
   * 按 `pinned DESC, updated_at DESC` 排序；无活跃项返回 `undefined`。
   */
  buildGlobalProfileSnapshot(maxItems = DEFAULT_SNAPSHOT_MAX_ITEMS): GlobalProfileSnapshot | undefined {
    const safeMax = Math.max(1, Math.min(12, Math.floor(maxItems)));
    const active = listProfileItems(this.db, { status: "active", limit: safeMax });
    if (active.length === 0) return undefined;
    return {
      items: active.map((item) => ({
        id: item.id,
        category: item.category,
        key: item.key,
        content: item.content,
        pinned: item.pinned,
      })),
    };
  }

  /**
   * 汇总供 ADR-028 课程学习计划生成参考的长期目标 / 时间约束 / 背景提示。
   */
  buildPlanProfileHints(): string[] {
    const active = listProfileItems(this.db, { status: "active", limit: 20 });
    return active
      .filter(
        (item) =>
          item.category === "goal" ||
          item.category === "constraint" ||
          item.category === "background",
      )
      .slice(0, 6)
      .map((item) => `[${CATEGORY_LABELS[item.category]}] ${item.content}`);
  }
}
