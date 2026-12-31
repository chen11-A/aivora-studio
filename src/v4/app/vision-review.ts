import { randomUUID } from "node:crypto";
import { digestJson } from "../observations";
import type { VisionRequest, VisionReview } from "./contracts";

interface Ticket { nonce: string; issuedAt: number; digest?: string }

/** A single pending approval per desktop window. Consume synchronously, before any I/O. */
export class VisionApprovalSession {
  private current?: Ticket;
  private epoch = 0;
  invalidate() { this.current = undefined; ++this.epoch; }

  cancel(digest: string) {
    if (this.current?.digest === digest) this.invalidate();
  }

  begin(request: VisionRequest, now: number) {
    const saved = this.current;
    if (request.phase !== "prepare" &&
        (request.phase !== "confirm" || !saved?.digest || saved.digest !== request.digest)) {
      throw Error("请先核对这一次审片的图片、文字与费用。授权已过期或已使用。");
    }
    this.invalidate();
    const epoch = this.epoch;
    const ticket: Ticket = request.phase === "confirm" ? saved! : { nonce: randomUUID(), issuedAt: now };
    const check = () => {
      if (epoch !== this.epoch) throw Error("审片确认已失效，请重新核对。");
    };
    return {
      check,
      issuedAt: ticket.issuedAt,
      seal: (details: Omit<VisionReview, "digest">, route: string, currentTime: number) => {
        check();
        const digest = digestJson([ticket.nonce, ticket.issuedAt, route, details]);
        if (currentTime < ticket.issuedAt || currentTime >= details.expiresAt)
          throw Error("审片批准已过期，请重新核对。");
        if (request.phase === "prepare") {
          if (!details.reason) this.current = { ...ticket, digest };
        } else {
          if (details.reason) throw Error(details.reason);
          if (request.phase !== "confirm" || request.consent !== true || digest !== ticket.digest)
            throw Error("未同意本笔上传或审片依据、图片、账户、模型及费用已变化。请重新核对。");
          if (details.paid && (!Number.isSafeInteger(request.paidLimitMicrosUsd) ||
              request.paidLimitMicrosUsd! < details.ceilingMicrosUsd))
            throw Error("请逐笔确认美元上限，不能低于这次审片的本地报价。");
        }
        return { ...details, digest };
      },
    };
  }
}
export type VisionTicket = ReturnType<VisionApprovalSession["begin"]>;
