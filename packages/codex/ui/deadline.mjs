import { overloaded } from '../leanlink/review-pressure.mjs';

export function providerHint(row){
  if(!row)return '';
  if(overloaded(row)){
    const kind=row.providerCode==='rateLimitExceeded'||row.httpStatus===429?'服务端限流':'服务端过载';
    return kind+'。未自动重发。可重新预览查看当前等待时间。';
  }
  if(row.providerCode==='usageLimitExceeded')return '已达到服务用量上限，请核对账户额度。';
  if(row.providerCode==='contextWindowExceeded')return '上下文过长，请缩短材料。';
  if(['responseStreamDisconnected','responseStreamConnectionFailed','responseTooManyFailedAttempts','httpConnectionFailed']
     .includes(row.providerCode))return '服务连接中断，请先核对工单和用量。';
  if(row.providerCode==='internalServerError')return '服务端内部错误，请先核对工单和用量。';
  return '';
}

// Keep historical and pre-admission failures distinct from confirmed paid work.
export function deadlineHint(row) {
  if(row?.reason!=='deadline')return '';
  const stage={
    setup:'初始化或登录超时，尚未提交模型请求。',
    admission:'已发出请求，未收到接收确认。',
    inference:'请求已接收，未获得完整答复。',
    completion:'已收到答复，未确认回合结束。',
    usage:'已收到答复和结束通知，用量未核实。',
    cleanup:'回合已结束，清理超时。',
  }[row.deadlineStage];
  if(typeof stage!=='string')return '';
  return '等待超时。'+stage+(row.deadlineStage==='setup'?'请检查本机 Codex 登录和网络。':
    '已提交的请求可能计费，请先查看工单，避免重复提交。');
}
