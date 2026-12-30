import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CrosshairIcon,
  GitCompareArrowsIcon,
  LoaderCircleIcon,
  MapPinIcon,
  MessageSquareIcon,
  ReplyIcon,
  SendIcon,
  XCircleIcon,
} from 'lucide-react'
import { useState } from 'react'
import type { CoreDraftSummary, CoreReviewRequestItem, CoreSpatialCommentItem } from '../core/core-client.ts'
import type { Vec3 } from '../core/mpr-geometry.ts'

export interface CommentsReviewPanelProps {
  readonly locale: 'zh-CN' | 'en-US'
  readonly readOnly: boolean
  readonly comments: readonly CoreSpatialCommentItem[]
  readonly pendingAnchorLps: Vec3 | null
  readonly activeDraft: CoreDraftSummary | null
  readonly reviews: readonly CoreReviewRequestItem[]
  readonly activeDiffReviewId: string | null
  readonly soloPolicyConfirmReviewId?: string | null | undefined
  readonly busyAction: string | null
  readonly errorMessage: string | null
  readonly onCreateComment: (message: string) => void
  readonly onClearPendingAnchor: () => void
  readonly onJumpToComment: (comment: CoreSpatialCommentItem) => void
  readonly onResolveComment: (commentId: string, nextStatus: 'resolved' | 'open') => void
  readonly onReplyComment?: ((commentId: string, message: string) => void) | undefined
  readonly onLoadCommentReplies?: ((commentId: string) => void) | undefined
  readonly onSubmitReview: (note: string) => void
  readonly onToggleReviewDiff: (review: CoreReviewRequestItem) => void
  readonly onApproveReview: (review: CoreReviewRequestItem) => void
  readonly onConfirmSoloPolicyAndApprove?: ((review: CoreReviewRequestItem) => void) | undefined
  readonly onCancelSoloPolicyConfirm?: (() => void) | undefined
  readonly onRejectReview: (review: CoreReviewRequestItem, reason: string) => void
}

export function CommentsReviewPanel({
  locale,
  readOnly,
  comments,
  pendingAnchorLps,
  activeDraft,
  reviews,
  activeDiffReviewId,
  soloPolicyConfirmReviewId = null,
  busyAction,
  errorMessage,
  onCreateComment,
  onClearPendingAnchor,
  onJumpToComment,
  onResolveComment,
  onReplyComment,
  onLoadCommentReplies,
  onSubmitReview,
  onToggleReviewDiff,
  onApproveReview,
  onConfirmSoloPolicyAndApprove,
  onCancelSoloPolicyConfirm,
  onRejectReview,
}: CommentsReviewPanelProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [commentText, setCommentText] = useState('')
  const [replyingCommentId, setReplyingCommentId] = useState<string | null>(null)
  const [replyDraft, setReplyDraft] = useState('')
  const [submitNote, setSubmitNote] = useState('')
  const [rejectingId, setRejectingId] = useState<string | null>(null)
  const [rejectReason, setRejectReason] = useState('')

  return (
    <div className="space-y-4 text-xs" data-testid="ms-comments-review-panel">
      {errorMessage !== null ? (
        <Alert variant="destructive">
          <AlertTriangleIcon aria-hidden="true" />
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {/* Section 1: Spatial Comments */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
            <MessageSquareIcon aria-hidden="true" className="size-3.5 text-info" />
            <span>{zh ? `空间批注 (${comments.length})` : `Spatial Comments (${comments.length})`}</span>
          </span>
        </div>

        {!readOnly ? (
          pendingAnchorLps ? (
            <div className="space-y-2 rounded-md border border-info/50 bg-muted/20 p-2.5" data-testid="ms-comment-composer">
              <div className="flex items-center justify-between gap-1 font-mono text-[10px] text-muted-foreground tabular-nums">
                <span className="inline-flex items-center gap-1 text-info">
                  <MapPinIcon aria-hidden="true" className="size-3" />
                  <span>
                    LPS {pendingAnchorLps[0].toFixed(1)}, {pendingAnchorLps[1].toFixed(1)}, {pendingAnchorLps[2].toFixed(1)} mm
                  </span>
                </span>
                <Button onClick={onClearPendingAnchor} size="xs" type="button" variant="ghost">
                  {zh ? '取消' : 'Cancel'}
                </Button>
              </div>
              <Textarea
                aria-label={zh ? '空间批注内容' : 'Spatial comment text'}
                className="min-h-14 text-xs"
                data-testid="ms-comment-textarea"
                onChange={e => setCommentText(e.target.value)}
                placeholder={zh ? '输入对该空间位置或病灶边界的阅片批注…' : 'Write a note anchored to this 3D location…'}
                value={commentText}
              />
              <Button
                agentResponsibility
                data-testid="ms-comment-submit-btn"
                disabled={busyAction !== null || commentText.trim().length === 0}
                onClick={() => {
                  const text = commentText.trim()
                  if (!text) return
                  onCreateComment(text)
                  setCommentText('')
                }}
                size="xs"
                type="button"
              >
                <SendIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '保存批注' : 'Save Note'}</span>
              </Button>
            </div>
          ) : (
            <p className="rounded-md border border-dashed p-2 text-[11px] text-muted-foreground">
              {zh
                ? '点击视口上方「空间批注」图标，再在任意切片点击病灶位置即可放置带 LPS 坐标的锚点批注。'
                : 'Select the Spatial Comment tool and click any slice to place an LPS-anchored note.'}
            </p>
          )
        ) : null}

        {comments.length > 0 ? (
          <div className="space-y-1.5">
            {comments.map(item => (
              <div
                className="space-y-1.5 rounded-md border bg-background p-2"
                data-testid={`ms-comment-item-${item.commentId}`}
                key={item.commentId}
              >
                <div className="flex items-start justify-between gap-1.5">
                  <p className="leading-snug text-foreground">{item.message}</p>
                  <Badge className="shrink-0 text-[10px]" variant={item.status === 'resolved' ? 'success' : 'warning'}>
                    {item.status === 'resolved' ? (zh ? '已解决' : 'Resolved') : (zh ? '待处理' : 'Open')}
                  </Badge>
                </div>
                <div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
                  <span className="font-mono tabular-nums">
                    LPS {item.pointLPS[0].toFixed(0)}, {item.pointLPS[1].toFixed(0)}, {item.pointLPS[2].toFixed(0)}
                  </span>
                  <div className="flex items-center gap-1">
                    <Button
                      data-testid={`ms-comment-jump-${item.commentId}`}
                      onClick={() => onJumpToComment(item)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      <CrosshairIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '定位' : 'Locate'}</span>
                    </Button>
                    {!readOnly && onReplyComment ? (
                      <Button
                        data-testid={`ms-comment-reply-btn-${item.commentId}`}
                        onClick={() => {
                          const opening = replyingCommentId !== item.commentId
                          setReplyingCommentId(opening ? item.commentId : null)
                          setReplyDraft('')
                          if (opening) onLoadCommentReplies?.(item.commentId)
                        }}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <ReplyIcon aria-hidden="true" className="size-3" />
                        <span>{zh ? '回复' : 'Reply'}</span>
                      </Button>
                    ) : null}
                    {!readOnly ? (
                      <Button
                        agentResponsibility
                        onClick={() => onResolveComment(item.commentId, item.status === 'resolved' ? 'open' : 'resolved')}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <span>{item.status === 'resolved' ? (zh ? '重开' : 'Reopen') : (zh ? '解决' : 'Resolve')}</span>
                      </Button>
                    ) : null}
                  </div>
                </div>
                {item.replies && item.replies.length > 0 ? (
                  <div className="space-y-1 border-t pt-1.5 pl-2" data-testid={`ms-comment-replies-${item.commentId}`}>
                    {item.replies.map(reply => (
                      <div className="rounded bg-muted/35 px-2 py-1 text-[11px]" key={reply.replyId}>
                        <span className="font-medium text-foreground">{reply.authorId}: </span>
                        <span className="text-muted-foreground">{reply.message}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
                {!readOnly && replyingCommentId === item.commentId && onReplyComment ? (
                  <div className="space-y-1.5 border-t pt-1.5">
                    <Input
                      aria-label={zh ? '回复批注' : 'Reply to comment'}
                      className="h-7 text-xs"
                      data-testid={`ms-comment-reply-input-${item.commentId}`}
                      onChange={e => setReplyDraft(e.target.value)}
                      placeholder={zh ? '输入回复内容…' : 'Write a reply…'}
                      value={replyDraft}
                    />
                    <div className="flex justify-end gap-1">
                      <Button onClick={() => setReplyingCommentId(null)} size="xs" type="button" variant="ghost">
                        {zh ? '取消' : 'Cancel'}
                      </Button>
                      <Button
                        agentResponsibility
                        data-testid={`ms-comment-reply-submit-${item.commentId}`}
                        disabled={busyAction !== null || replyDraft.trim().length === 0}
                        onClick={() => {
                          const text = replyDraft.trim()
                          if (!text) return
                          onReplyComment(item.commentId, text)
                          setReplyDraft('')
                          setReplyingCommentId(null)
                        }}
                        size="xs"
                        type="button"
                      >
                        <span>{zh ? '发送回复' : 'Send'}</span>
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* Section 2: Review Queue & Visual Diff */}
      <div className="space-y-2 border-t pt-3">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
            <GitCompareArrowsIcon aria-hidden="true" className="size-3.5 text-info" />
            <span>{zh ? `修订审核队列 (${reviews.length})` : `Review Queue (${reviews.length})`}</span>
          </span>
        </div>

        {/* Submit open draft to review */}
        {!readOnly && activeDraft && activeDraft.status === 'open' ? (
          <div className="space-y-1.5 rounded-md border bg-muted/20 p-2.5">
            <div className="font-medium text-foreground">
              {zh ? `提交草稿 ${activeDraft.head.id}@${activeDraft.head.revision} 审核` : `Submit draft ${activeDraft.head.id}@${activeDraft.head.revision}`}
            </div>
            <Input
              aria-label={zh ? '审核提交说明' : 'Review submission note'}
              className="h-7 text-xs"
              data-testid="ms-review-note-input"
              onChange={e => setSubmitNote(e.target.value)}
              placeholder={zh ? '提交说明（可选）' : 'Submission note (optional)'}
              value={submitNote}
            />
            <Button
              agentResponsibility
              data-testid="ms-submit-review-btn"
              disabled={busyAction !== null}
              onClick={() => {
                onSubmitReview(submitNote.trim())
                setSubmitNote('')
              }}
              size="xs"
              type="button"
            >
              {busyAction === 'submit-review' ? (
                <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
              ) : (
                <SendIcon aria-hidden="true" className="size-3" />
              )}
              <span>{zh ? '校验并提交审核' : 'Validate & Submit Review'}</span>
            </Button>
          </div>
        ) : null}

        {reviews.length === 0 ? (
          <p className="rounded-md border border-dashed p-3 text-center text-[11px] text-muted-foreground">
            {zh ? '当前项目尚无待审或已审修订请求。' : 'No review requests in this project yet.'}
          </p>
        ) : (
          <div className="space-y-2">
            {reviews.map(review => {
              const diffActive = activeDiffReviewId === review.reviewId
              const isRejecting = rejectingId === review.reviewId
              return (
                <div
                  className={diffActive
                    ? 'space-y-2 rounded-md border border-info bg-accent/25 p-2.5'
                    : 'space-y-2 rounded-md border bg-background p-2.5'}
                  data-testid={`ms-review-item-${review.reviewId}`}
                  key={review.reviewId}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-mono text-[11px] font-medium text-foreground">
                      {review.candidate.id}@{review.candidate.revision}
                    </span>
                    <Badge
                      variant={review.status === 'approved' ? 'success' : review.status === 'rejected' ? 'destructive' : 'warning'}
                    >
                      {review.status === 'approved'
                        ? (zh ? '已批准' : 'Approved')
                        : review.status === 'rejected'
                          ? (zh ? '已驳回' : 'Rejected')
                          : (zh ? '待审核' : 'Pending')}
                    </Badge>
                  </div>

                  {review.note ? (
                    <p className="text-[11px] text-muted-foreground">{review.note}</p>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground tabular-nums">
                    <span className="text-success">+{review.summary.totalAddedVoxels}</span>
                    <span className="text-destructive">-{review.summary.totalRemovedVoxels}</span>
                    <span>Δ {review.summary.netVolumeDeltaMl >= 0 ? '+' : ''}{review.summary.netVolumeDeltaMl.toFixed(2)} mL</span>
                    <span>{review.summary.changedSlicesCount} {zh ? '层变更' : 'slices'}</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      data-testid={`ms-review-diff-btn-${review.reviewId}`}
                      onClick={() => onToggleReviewDiff(review)}
                      size="xs"
                      type="button"
                      variant={diffActive ? 'secondary' : 'outline'}
                    >
                      <GitCompareArrowsIcon aria-hidden="true" className="size-3" />
                      <span>{diffActive ? (zh ? '关闭差异叠加' : 'Hide Diff') : (zh ? '差异对比' : 'Show Diff')}</span>
                    </Button>

                    {!readOnly && review.status === 'pending' ? (
                      <>
                        <Button
                          agentResponsibility
                          data-testid={`ms-review-approve-btn-${review.reviewId}`}
                          disabled={busyAction !== null}
                          onClick={() => onApproveReview(review)}
                          size="xs"
                          type="button"
                        >
                          <CheckCircle2Icon aria-hidden="true" className="size-3" />
                          <span>{zh ? '批准' : 'Approve'}</span>
                        </Button>
                        <Button
                          disabled={busyAction !== null}
                          onClick={() => {
                            setRejectingId(isRejecting ? null : review.reviewId)
                            setRejectReason('')
                          }}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          <XCircleIcon aria-hidden="true" className="size-3 text-destructive" />
                          <span>{zh ? '驳回' : 'Reject'}</span>
                        </Button>
                      </>
                    ) : null}
                  </div>

                  {!readOnly && soloPolicyConfirmReviewId === review.reviewId && onConfirmSoloPolicyAndApprove ? (
                    <div
                      className="space-y-1.5 rounded border border-warning/60 bg-warning/10 p-2 text-[11px]"
                      data-testid={`ms-review-solo-confirm-${review.reviewId}`}
                    >
                      <p className="text-foreground">
                        {zh
                          ? '当前项目启用了多人复核策略，禁止提交人直接自审。如确属单人科研场景，请显式确认切换为单人自审策略后再批准。'
                          : 'Multi-reviewer policy prevents self-approval. Confirm explicitly before switching this project to solo-research mode.'}
                      </p>
                      <div className="flex flex-wrap justify-end gap-1">
                        {onCancelSoloPolicyConfirm ? (
                          <Button onClick={onCancelSoloPolicyConfirm} size="xs" type="button" variant="ghost">
                            {zh ? '保持多人复核' : 'Cancel'}
                          </Button>
                        ) : null}
                        <Button
                          agentResponsibility
                          data-testid={`ms-review-solo-confirm-btn-${review.reviewId}`}
                          disabled={busyAction !== null}
                          onClick={() => onConfirmSoloPolicyAndApprove(review)}
                          size="xs"
                          type="button"
                          variant="secondary"
                        >
                          <span>{zh ? '确认切换为单人自审并批准' : 'Switch to solo & approve'}</span>
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {isRejecting ? (
                    <div className="space-y-1.5 border-t pt-2">
                      <Input
                        aria-label={zh ? '驳回理由' : 'Rejection reason'}
                        className="h-7 text-xs"
                        onChange={e => setRejectReason(e.target.value)}
                        placeholder={zh ? '请填写驳回理由（必填）' : 'Rejection reason (required)'}
                        value={rejectReason}
                      />
                      <div className="flex justify-end gap-1">
                        <Button onClick={() => setRejectingId(null)} size="xs" type="button" variant="ghost">
                          {zh ? '取消' : 'Cancel'}
                        </Button>
                        <Button
                          agentResponsibility
                          disabled={rejectReason.trim().length === 0 || busyAction !== null}
                          onClick={() => {
                            onRejectReview(review, rejectReason.trim())
                            setRejectingId(null)
                            setRejectReason('')
                          }}
                          size="xs"
                          type="button"
                          variant="destructive"
                        >
                          <span>{zh ? '确认驳回' : 'Confirm Reject'}</span>
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
