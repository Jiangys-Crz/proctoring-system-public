import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { isPublicTestExam } from '@/lib/public-test';
import { AuthError, requireUser } from '@/lib/auth';
import { canManageExam, getExamAccess, monitorRoomScope } from '@/lib/permissions';
import { publicDto, PUBLIC_USER_SELECT } from '@/lib/public-dto';
import { options, fail, ok, RequestParseError, toErrorMessage } from '@/lib/http';

const RoomUpsertSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(100),
  proctorNumberIds: z.array(z.string().min(1)).default([]),
  candidateExamNumbers: z.array(z.string().min(1)).default([]),
  requireSecondCamera: z.boolean().optional(),
  requireFrontCamera: z.boolean().optional(),
  loginMode: z.enum(['CREDENTIALS', 'SECOND_CAMERA_QR']).optional(),
  loginReviewMode: z.enum(['MANUAL', 'AUTO']).optional()
});

const RoomsUpsertSchema = z.object({
  rooms: z.array(RoomUpsertSchema).min(1)
});

type RoomUpsertInput = z.infer<typeof RoomUpsertSchema>;

const publicCandidateFields = { omit: { password: true, loginIp: true, loginIpBoundAt: true, loginIpReleasedAt: true } } as const;
const candidateAssignmentSelect = { id: true, examNumber: true, teamName: true } as const;

function uniqueTrimmed(values: string[]) {
  return Array.from(new Set(values.map((item) => item.trim()).filter(Boolean)));
}

async function upsertRoom(tx: Prisma.TransactionClient, examId: string, input: RoomUpsertInput, allowUserCreation: boolean) {
  const proctorNumberIds = uniqueTrimmed(input.proctorNumberIds);
  const candidateExamNumbers = uniqueTrimmed(input.candidateExamNumbers);
  const roomName = input.name.trim();
  if (input.id && !await tx.examRoom.findFirst({ where: { id: input.id, examId }, select: { id: true } })) throw new RequestParseError('考室不存在');
  const upserted = input.id
    ? await tx.examRoom.update({
        where: { id: input.id },
        data: {
          name: roomName,
          ...(input.requireSecondCamera === undefined ? {} : { requireSecondCamera: input.requireSecondCamera }),
          ...(input.requireFrontCamera === undefined ? {} : { requireFrontCamera: input.requireFrontCamera }),
          ...(input.loginMode === undefined ? {} : { loginMode: input.loginMode }),
          ...(input.loginReviewMode === undefined ? {} : { loginReviewMode: input.loginReviewMode })
        }
      })
    : await tx.examRoom.create({
        data: {
          examId,
          name: roomName,
          requireSecondCamera: input.requireSecondCamera ?? true,
          requireFrontCamera: input.requireFrontCamera ?? true,
          loginMode: input.loginMode ?? 'CREDENTIALS',
          loginReviewMode: input.loginReviewMode ?? 'AUTO'
        }
      });

  if (upserted.examId !== examId) throw new RequestParseError('考室不存在');

  let candidates = candidateExamNumbers.length
    ? await tx.candidate.findMany({
        where: {
          examId,
          examNumber: { in: candidateExamNumbers }
        },
        select: candidateAssignmentSelect
      })
    : [];
  const foundExamNumbers = new Set(candidates.map((candidate) => candidate.examNumber));
  const missingCandidateExamNumbers = candidateExamNumbers.filter((examNumber) => !foundExamNumbers.has(examNumber));
  if (missingCandidateExamNumbers.length) {
    throw new RequestParseError(`考室 ${input.name} 中存在未导入的考号`, { missingCandidateExamNumbers });
  }
  const teamNames = Array.from(new Set(candidates.map(candidate => candidate.teamName).filter((name): name is string => Boolean(name))));
  if (teamNames.length) {
    const teamMembers = await tx.candidate.findMany({ where: { examId, teamName: { in: teamNames } }, select: candidateAssignmentSelect });
    candidates = Array.from(new Map([...candidates, ...teamMembers].map(candidate => [candidate.id, candidate])).values());
  }

  await tx.examRoomProctor.deleteMany({ where: { roomId: upserted.id } });
  await tx.examRoomCandidate.deleteMany({ where: { roomId: upserted.id } });
  if (candidates.length) {
    await tx.examRoomCandidate.deleteMany({
      where: { candidateId: { in: candidates.map(candidate => candidate.id) }, room: { examId } }
    });
  }

  const proctorIds = new Set<string>();
  for (const numberId of proctorNumberIds) {
    const matches = await tx.user.findMany({ where: { numberId }, select: { id: true }, take: 2 });
    if (matches.length > 1) throw new RequestParseError(`监考学号 ${numberId} 对应多个用户，请使用“姓名＋学号”指定监考员`);
    const qualified = numberId.match(/^(.+)[+＋]([^+＋]+)$/);
    const found = qualified ? await tx.user.findUnique({ where: { realName_numberId: { realName: qualified[1].trim(), numberId: qualified[2].trim() } }, select: { id: true } }) : matches[0];
    if (!found && (qualified || !allowUserCreation)) throw new RequestParseError(`监考员 ${numberId} 尚未导入`);
    const proctor = found ?? await tx.user.create({ data: { numberId, role: 'ADMIN' }, select: { id: true } });
    proctorIds.add(proctor.id);
  }
  if (proctorIds.size) {
    await tx.examRoomProctor.createMany({
      data: Array.from(proctorIds, userId => ({ roomId: upserted.id, userId }))
    });
  }
  if (candidates.length) {
    await tx.examRoomCandidate.createMany({
      data: candidates.map(candidate => ({ roomId: upserted.id, candidateId: candidate.id }))
    });
  }

  return tx.examRoom.findUnique({
    where: { id: upserted.id },
    include: {
      proctors: { include: { user: { select: PUBLIC_USER_SELECT } } },
      candidates: { include: { candidate: publicCandidateFields } }
    }
  });
}

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await getExamAccess(user, id)).accessible) return fail('无权查看该考试的考室', 403);
    const rooms = await prisma.examRoom.findMany({
      where: monitorRoomScope(user, id),
      include: {
        proctors: { include: { user: { select: PUBLIC_USER_SELECT } }, orderBy: { user: { numberId: 'asc' } } },
        candidates: { where: { candidate: { examId: id } }, include: { candidate: publicCandidateFields }, orderBy: { candidate: { seatNo: 'asc' } } }
      },
      orderBy: { createdAt: 'asc' }
    });
    return ok(publicDto(rooms));
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(request);
    const { id } = await context.params;
    if (!await canManageExam(user, id)) return fail('无权管理该考试的考室', 403);
    if (await isPublicTestExam(id)) return fail('公开测试考室由系统维护，必须使用第二机位', 403);
    const body = await request.json();
    const roomsInput = 'rooms' in body ? RoomsUpsertSchema.parse(body).rooms : [RoomUpsertSchema.parse(body)];
    const exam = await prisma.exam.findUnique({ where: { id }, select: { id: true } });
    if (!exam) return fail('考试不存在', 404);

    const rooms = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${id} FOR UPDATE`;
      if (!await canManageExam(user, id, tx)) throw new AuthError('无权管理该考试的考室', 403);
      const result = [];
      for (const roomInput of roomsInput) {
        result.push(await upsertRoom(tx, id, roomInput, user.role === 'SUPER_ADMIN'));
      }
      return result;
    });

    return ok(publicDto(roomsInput.length === 1 ? rooms[0] : { imported: rooms.length, rooms }), { status: 201 });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError || error instanceof z.ZodError) return fail(error.message || '请求参数不正确', 400, error instanceof RequestParseError ? error.details : error.flatten());
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') return fail('本场考试已存在同名考室，请使用不同的考室名称；修改已有考室请点击“修改”', 409);
    return fail(toErrorMessage(error), 500);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(request);
    const { id } = await context.params;
    if (!await canManageExam(user, id)) return fail('无权管理该考试的考室', 403);
    if (await isPublicTestExam(id)) return fail('公开测试考室长期开放，不能删除', 403);
    const { searchParams } = new URL(request.url);
    const roomId = searchParams.get('roomId');
    if (!roomId) return fail('缺少 roomId', 400);
    const room = await prisma.examRoom.findFirst({ where: { id: roomId, examId: id }, select: { id: true } });
    if (!room) return fail('考室不存在', 404);
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${id} FOR UPDATE`;
      if (!await canManageExam(user, id, tx)) throw new AuthError('无权管理该考试的考室', 403);
      await tx.examRoom.deleteMany({ where: { id: roomId, examId: id } });
    });
    return ok({ deleted: true });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
