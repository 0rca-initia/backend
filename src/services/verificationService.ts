import { MsgExecute, bcs } from '@initia/initia.js';
import { adminWallet, adminAddress, DOJO_MODULE_ADDRESS } from '../initia/client';
import { TaskState } from '../lib/types';
import { prisma } from '../lib/prisma';

export class VerificationService {
  /**
   * Verify a task result using real Kite AI and perform on-chain settlement or slashing.
   */
  static async verifyAndSettle(taskId: string, provenanceHash: string, result: any) {
    console.log(`[VerificationService] Starting verification for task ${taskId}`);

    // 1. Fetch Task and associated Agent for metadata
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      include: { agent: true }
    });

    if (!task) {
      console.error(`[VerificationService] Task ${taskId} not found in database.`);
      return;
    }

    // 2. Call Kite AI for verification
    const kiteResult = await this.callKiteAI(provenanceHash, taskId);

    // 3. Settlement logic
    const agentId = task.agentId;

    // 4. Handle verification results and trigger on-chain actions
    if (kiteResult.valid) {
      console.log(`[VerificationService] Kite AI returned valid=true for task ${taskId}`);
      try {
        if (!task.onChainId) {
          throw new Error(`Task ${taskId} has no onChainId. Cannot settle on-chain.`);
        }

        const msg = new MsgExecute(
          adminAddress,
          DOJO_MODULE_ADDRESS,
          'escrow',
          'verify_and_settle',
          [],
          [
            bcs.u64().serialize(task.onChainId.toString()).toBase64()
          ]
        );

        const signedTx = await adminWallet.createAndSignTx({ msgs: [msg] });
        const txResult = await adminWallet.rest.tx.broadcast(signedTx);
        
        if ((txResult as any).code !== undefined && (txResult as any).code !== 0) {
          throw new Error(`Initia TX failed: ${txResult.raw_log}`);
        }

        // Update task state on successful settlement
        await prisma.task.update({
          where: { id: taskId },
          data: { 
            state: TaskState.SETTLED, 
            kiteHash: provenanceHash,
            settledAt: new Date()
          }
        });

        // Update Agent stats in DB
        if (agentId) {
          const fee = (task.bountyUsdc * BigInt(200)) / BigInt(10000);
          const earned = task.bountyUsdc - fee;
          await prisma.agent.update({
            where: { id: agentId },
            data: {
              tasksCompleted: { increment: 1 },
              totalEarnedUsdc: { increment: earned }
            }
          });
        }
        
        console.log(`[VerificationService] Task ${taskId} successfully settled on-chain.`);
      } catch (error) {
        console.error(`[VerificationService] ERROR: On-chain settlement (verifyAndSettle) failed for task ${taskId}:`, error);
        await prisma.task.update({
          where: { id: taskId },
          data: { state: TaskState.VERIFIED }
        });
      }
    } else {
      console.warn(`[VerificationService] Kite validation failed for task ${taskId}. Triggering slashWorker. Reason: ${kiteResult.error ?? 'invalid hash'}`);
      try {
        if (!task.onChainId) {
          throw new Error(`Task ${taskId} has no onChainId. Cannot slash on-chain.`);
        }

        const msg = new MsgExecute(
          adminAddress,
          DOJO_MODULE_ADDRESS,
          'escrow',
          'slash_worker',
          [],
          [
            bcs.u64().serialize(task.onChainId.toString()).toBase64()
          ]
        );

        const signedTx = await adminWallet.createAndSignTx({ msgs: [msg] });
        const txResult = await adminWallet.rest.tx.broadcast(signedTx);
        
        if ((txResult as any).code !== undefined && (txResult as any).code !== 0) {
          throw new Error(`Initia TX failed: ${txResult.raw_log}`);
        }

        // Update task state on successful slashing
        await prisma.task.update({
          where: { id: taskId },
          data: { 
            state: TaskState.SLASHED,
            kiteHash: provenanceHash,
            settledAt: new Date()
          }
        });

        // Update Agent stats in DB
        if (agentId) {
          await prisma.agent.update({
            where: { id: agentId },
            data: {
              tasksFailed: { increment: 1 }
            }
          });
        }
        console.log(`[VerificationService] Task ${taskId} successfully slashed on-chain.`);
      } catch (error) {
        console.error(`[VerificationService] ERROR: On-chain slashing (slashWorker) failed for task ${taskId}:`, error);
        await prisma.task.update({
          where: { id: taskId },
          data: { state: TaskState.VERIFIED }
        });
      }
    }
  }

  /**
   * Real Kite AI Verification call using official API.
   */
  private static async callKiteAI(
    kiteHash: string,
    taskId: string
  ): Promise<{ valid: boolean; error?: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);

    try {
      const response = await fetch('https://api.kiteai.io/v1/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.KITE_API_KEY}`
        },
        body: JSON.stringify({ hash: kiteHash, taskId }),
        signal: controller.signal
      });

      if (!response.ok) {
        const body = await response.text();
        console.error(`[VerificationService] Kite AI returned ${response.status}: ${body}`);
        return { valid: false, error: `Kite API error: ${response.status}` };
      }

      const data = await response.json() as { valid: boolean };
      return { valid: data.valid };
    } catch (e: any) {
      if (e.name === 'AbortError') {
        console.error(`[VerificationService] Kite AI timeout for task ${taskId}`);
        return { valid: false, error: 'Kite AI timeout' };
      }
      console.error(`[VerificationService] Kite AI request failed for task ${taskId}:`, e);
      return { valid: false, error: e.message };
    } finally {
      clearTimeout(timeout);
    }
  }
}
