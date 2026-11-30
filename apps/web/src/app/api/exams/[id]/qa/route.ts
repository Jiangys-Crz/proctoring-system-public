import { admittedQaRead, admittedQaWrite } from '@/lib/qa-admission';
import { appendQuestionMessage, ensureQuestionMessages, nextPublicationId, qaAnnouncementVisibility, qaAuthorLabel, qaContentDto, qaMessagesForRead, qaQuestionTransaction, refreshQuestionSummary, requireQuestionExam, reconcileQuestionPublication } from '@/lib/qa-thread';
import { publicQuestionAnnouncement } from '@/lib/public-question-announcement';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { canAccessCandidate, candidateRoomScope, canManageExam, getExamAccess } from '@/lib/permissions';
import { fail, ok, options, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { settleReads } from '@/lib/request-admission';
import { attachQaImages, hasQaImageDraftLinks } from '@/lib/qa-image-assets';
import type { Prisma } from '@prisma/client';

const ActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('reply'), questionId: z.string().min(1), content: z.string().trim().min(1).max(10000) }),
  z.object({ action: z.literal('publish'), questionId: z.string().min(1), published: z.boolean() }),
  z.object({ action: z.literal('announce'), content: z.string().trim().min(1).max(10000), candidateId: z.string().min(1).nullable().optional() })
]);

async function getQa(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const { accessible, manageable } = await getExamAccess(user, id);
    if (!accessible) return fail('无权查看该考试答疑', 403);
    const candidateScope = manageable ? { examId: id } : candidateRoomScope(id, user.id);
    const [questions, announcements, candidates] = await settleReads([
      prisma.examQuestion.findMany({
        where: { examId: id, candidate: candidateScope },
        include: {
          candidate: { select: { id: true, examNumber: true, name: true, teamName: true, seatNo: true } },
          answeredBy: { select: { id: true, realName: true, nickname: true, username: true } },
          messages: { include: { createdBy: { select: { id: true, realName: true, nickname: true, username: true } } }, orderBy: [{ threadOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] }
        },
        orderBy: [{ answeredAt: 'asc' }, { createdAt: 'desc' }]
      }),
      prisma.examAnnouncement.findMany({
        where: { AND: [qaAnnouncementVisibility()], examId: id, OR: [{ candidateId: null }, { candidate: candidateScope }] },
        include: {
          createdBy: { select: { id: true, realName: true, nickname: true, username: true } },
          candidate: { select: { id: true, examNumber: true, name: true, teamName: true } }
        },
        orderBy: { createdAt: 'desc' },
        take: 50
      }),
      prisma.candidate.findMany({
        where: candidateScope,
        select: { id: true, examNumber: true, name: true, teamName: true, seatNo: true },
        orderBy: { examNumber: 'asc' }
      })
    ]);
    return ok(qaContentDto({ questions: questions.map(question => ({ ...question, messages: qaMessagesForRead(question) })), announcements, candidates, canManage: manageable }));
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

async function postQa(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(request);
    const { id } = await context.params;
    const { accessible, manageable } = await getExamAccess(user, id);
    if (!accessible) return fail('无权处理该考试答疑', 403);
    const input = await parseBody(request, ActionSchema, 65536);
    if (input.action === 'announce') {
      if (!input.candidateId && !manageable) return fail('只有考试管理员可以向全体考生发布公告，请选择负责考室的考生', 403);
      if (input.candidateId) {
        const candidate = await prisma.candidate.findFirst({ where: { id: input.candidateId, examId: id } });
        if (!candidate) return fail('目标考生不存在', 404);
        if (!manageable && !(await canAccessCandidate(user, candidate.id))) return fail('无权向该考生发布公告', 403);
      }
      const create = (db: Pick<Prisma.TransactionClient, 'examAnnouncement'>) => db.examAnnouncement.create({
        data: { examId: id, candidateId: input.candidateId || null, deliveredAt: new Date(), content: input.content, createdById: user.id, creatorLabel: qaAuthorLabel(user) },
        include: {
          createdBy: { select: { id: true, realName: true, nickname: true, username: true } },
          candidate: { select: { id: true, examNumber: true, name: true, teamName: true } }
        }
      });
      const announcement = hasQaImageDraftLinks(input.content) ? await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${id} FOR SHARE`;
        await attachQaImages(tx, { examId: id, uploaderScope: `admin:${user.id}` }, input.content);
        return create(tx);
      }, { isolationLevel: 'ReadCommitted' }) : await create(prisma);
      return ok(qaContentDto(announcement), { status: 201 });
    }
    if (input.action === 'publish' && !manageable) return fail('只有考试管理员可以公开答疑', 403);
    const question = await prisma.examQuestion.findFirst({ where: { id: input.questionId, examId: id }, select: { id: true, candidateId: true } });
    if (!question) return fail('提问不存在', 404);
    if (!manageable && !(await canAccessCandidate(user, question.candidateId))) return fail('无权回复该考生', 403);
    const updated = await qaQuestionTransaction(question.id, async tx => {
      const current = await tx.examQuestion.findUnique({ where: { id: question.id } });
      requireQuestionExam(current, id);
      await ensureQuestionMessages(tx, question.id);
      if (input.action === 'publish') {
        if (!await canManageExam(user, id, tx)) throw new AuthError('只有考试管理员可以公开答疑', 403);
        if (current!.isPublished !== input.published || (input.published && !current!.publicationId)) {
          const publicationId = nextPublicationId(input.published);
          const fresh = await tx.examQuestion.update({ where: { id: question.id }, data: { isPublished: input.published, publicationId } });
          await reconcileQuestionPublication(tx, question.id, input.published, publicationId);
          if (input.published) {
            await tx.examAnnouncement.create({ data: { examId: id, candidateId: null,
              deliveredAt: new Date(), content: publicQuestionAnnouncement(fresh), createdById: user.id, creatorLabel: qaAuthorLabel(user),
              sourceQuestionId: question.id, sourcePublicationId: publicationId } });
          }
        }
      } else {
        await attachQaImages(tx, { examId: id, uploaderScope: `admin:${user.id}` }, input.content);
        await appendQuestionMessage(tx, question.id, { sender: 'ADMIN', content: input.content, createdById: user.id, creatorLabel: qaAuthorLabel(user) });
        await refreshQuestionSummary(tx, question.id);
      }
      return tx.examQuestion.findUniqueOrThrow({ where: { id: question.id }, include: {
        candidate: { select: { id: true, examNumber: true, name: true, teamName: true, seatNo: true } },
        answeredBy: { select: { id: true, realName: true, nickname: true, username: true } },
        messages: { include: { createdBy: { select: { id: true, realName: true, nickname: true, username: true } } }, orderBy: [{ threadOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] },
      } });
    });
    return ok(qaContentDto(updated));
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) { return admittedQaRead(request, () => getQa(request, context)); }
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) { return admittedQaWrite(request, () => postQa(request, context)); }
