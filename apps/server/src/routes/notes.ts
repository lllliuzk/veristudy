import type { FastifyInstance } from "fastify";

import {
  noteFileQuerySchema,
  noteProposalsQuerySchema,
  noteRefineRequestSchema,
  noteSnapshotsQuerySchema,
  noteSyncRequestSchema,
  noteTreeQuerySchema,
  saveNoteFileRequestSchema,
} from "@study-agent/shared";

import type { NotesService } from "../notes/service.js";
import { parseWith } from "../utils/validate.js";

export interface NoteRoutesOptions {
  notes: NotesService;
}

/**
 * 受保护个人笔记工作区 HTTP 路由（docs/DESIGN.md §17，ADR-019 二期）。
 * 路由只做协议校验与转发，所有文件 IO 与路径安全护栏均位于 `NotesService`。
 */
export async function noteRoutes(
  app: FastifyInstance,
  options: NoteRoutesOptions,
): Promise<void> {
  const { notes } = options;

  app.get("/notes/mounts", async () => {
    return { mounts: notes.listMounts() };
  });

  app.get("/notes/tree", async (request) => {
    const query = parseWith(noteTreeQuerySchema, request.query);
    const nodes = await notes.listTree(query.mountId);
    return { mountId: query.mountId, nodes };
  });

  app.get("/notes/file", async (request) => {
    const query = parseWith(noteFileQuerySchema, request.query);
    return notes.readNote(query.mountId, query.path);
  });

  app.put("/notes/file", async (request) => {
    const body = parseWith(saveNoteFileRequestSchema, request.body);
    return notes.saveNote({
      mountId: body.mountId,
      relativePath: body.path,
      content: body.content,
      ...(body.baseHash === undefined ? {} : { baseHash: body.baseHash }),
      reason: "manual_edit",
    });
  });

  app.get("/notes/snapshots", async (request) => {
    const query = parseWith(noteSnapshotsQuerySchema, request.query);
    const snapshots = await notes.listSnapshots(query.mountId, query.path);
    return { snapshots };
  });

  app.post<{ Params: { id: string } }>("/notes/snapshots/:id/rollback", async (request) => {
    return notes.rollbackSnapshot(request.params.id);
  });

  app.get("/notes/proposals", async (request) => {
    const query = parseWith(noteProposalsQuerySchema, request.query);
    const proposals = notes.listProposals({
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId }),
    });
    return { proposals };
  });

  app.post<{ Params: { id: string } }>("/notes/proposals/:id/apply", async (request) => {
    return notes.applyProposal(request.params.id);
  });

  app.post<{ Params: { id: string } }>("/notes/proposals/:id/reject", async (request) => {
    const proposal = notes.rejectProposal(request.params.id);
    return { proposal };
  });

  app.post("/notes/refine", async (request) => {
    const body = parseWith(noteRefineRequestSchema, request.body);
    return notes.refineSelection(body);
  });

  app.post("/notes/sync", async (request) => {
    const body = parseWith(noteSyncRequestSchema, request.body);
    return notes.syncToCourse(body);
  });
}
