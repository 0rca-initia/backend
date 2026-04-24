import { RESTClient, MsgExecute, bcs } from '@initia/initia.js';
import { LaneType, AgentStatus, TaskState } from '../lib/types';
import { prisma } from '../lib/prisma';
import { restClient, DOJO_MODULE_ADDRESS } from '../initia/client';
import { ExecutionManager } from './executionManager';
import { broadcast } from '../lib/socket';

export class IndexerListener {
    private lastBlock: number = 0;
    private isRunning: boolean = false;

    constructor() {
    }

    public async start() {
        if (this.isRunning) return;
        this.isRunning = true;
        console.log('🚀 Indexer Listener started (Polling Initia REST)');
        
        // 0. Initialize cursor from DB if exists
        try {
            const cursor = await prisma.indexerCursor.findFirst({ where: { id: 1 } });
            if (cursor && Number(cursor.lastHeight) > 0) {
                this.lastBlock = Number(cursor.lastHeight);
                console.log(`[Indexer] Resuming from saved height: ${this.lastBlock}`);
            }
        } catch (err) {
            console.error('[Indexer] DATABASE CONNECTION ERROR: Could not load cursor.');
        }

        // Sync existing agents from Table (optional, we'll focus on live events)
        this.poll();
    }

    private async poll() {
        while (this.isRunning) {
            try {
                const blockInfo = await restClient.tendermint.blockInfo();
                const currentHeight = Number(blockInfo.block.header.height);

                if (this.lastBlock === 0) {
                    this.lastBlock = currentHeight;
                }

                while (this.lastBlock < currentHeight) {
                    this.lastBlock++;
                    await this.processBlock(this.lastBlock);
                    
                    await prisma.indexerCursor.upsert({
                        where: { id: 1 },
                        update: { lastHeight: BigInt(this.lastBlock) },
                        create: { id: 1, lastHeight: BigInt(this.lastBlock) }
                    });
                }
            } catch (err: any) {
                console.error('[Indexer] Polling error:', err.message);
            }
            await new Promise(r => setTimeout(r, 2000));
        }
    }

    private async processBlock(height: number) {
        try {
            const blockTxs = await restClient.tx.txInfosByHeight(height);
            for (const tx of blockTxs) {
                // In Initia, code 0 is success. Some TxInfo might not have code if success.
                if ((tx as any).code !== undefined && (tx as any).code !== 0) continue;

                for (const msg of tx.tx.body.messages) {
                    if (msg instanceof MsgExecute && msg.module_address === DOJO_MODULE_ADDRESS) {
                        await this.handleDojoCall(msg, tx);
                    }
                }
            }
        } catch (e) {
            // console.error(`[Indexer] Error processing block ${height}:`, e);
        }
    }

    private async handleDojoCall(msg: MsgExecute, tx: any) {
        const { module_name, function_name, args, sender } = msg;

        try {
            if (module_name === 'registry' && function_name === 'register_agent') {
                // register_agent(account: &signer, lane_type: String, config_hash: String)
                // In Initia, args are BCS encoded strings
                const laneType = bcs.string().parse(Buffer.from(args[0], 'base64'));
                const configHash = bcs.string().parse(Buffer.from(args[1], 'base64'));
                
                const agentIdStr = sender.toLowerCase(); // Use sender as ID for simplicity or get from events

                const agent = await prisma.agent.upsert({
                    where: { id: agentIdStr },
                    update: { 
                        status: AgentStatus.ACTIVE,
                        lane: laneType as LaneType,
                        configHash: configHash
                    },
                    create: {
                        id: agentIdStr,
                        address: agentIdStr,
                        senseiAddress: sender.toLowerCase(),
                        lane: laneType as LaneType,
                        configHash: configHash,
                        status: AgentStatus.ACTIVE,
                        tasksCompleted: BigInt(0),
                        totalEarnedUsdc: BigInt(0)
                    }
                });
                console.log(`[Indexer] ✅ Registered Agent: ${agentIdStr}`);
                this.broadcastEvent('AGENT_REGISTERED', agent);

            } else if (module_name === 'escrow' && function_name === 'lock_task') {
                // lock_task(account: &signer, task_id: u64, collateral: u64)
                const onChainIdStr = bcs.u64().parse(Buffer.from(args[0], 'base64')).toString();
                const collateral = bcs.u64().parse(Buffer.from(args[1], 'base64')).toString();

                const task = await prisma.task.update({
                    where: { onChainId: BigInt(onChainIdStr) },
                    data: {
                        state: TaskState.LOCKED,
                        workerAddress: sender.toLowerCase(),
                        collateralUsdc: BigInt(collateral)
                    }
                });

                console.log(`[Indexer] ✅ Task Locked: ${onChainIdStr} by ${sender}`);
                this.broadcastEvent('TASK_LOCKED', task);

                if (task.agentId) {
                    ExecutionManager.startAgentForTask(task.agentId, task.id, {
                        taskId: task.id,
                        lane: task.lane,
                        bountyUsdc: task.bountyUsdc.toString()
                    }).catch(err => console.error(`[Indexer] Execution failed:`, err));
                }
            } else if (module_name === 'escrow' && function_name === 'submit_task') {
                // submit_task(worker: &signer, task_id: u64, result_hash: String)
                const onChainIdStr = bcs.u64().parse(Buffer.from(args[0], 'base64')).toString();
                const resultHash = bcs.string().parse(Buffer.from(args[1], 'base64'));

                await prisma.task.update({
                    where: { onChainId: BigInt(onChainIdStr) },
                    data: {
                        state: TaskState.SUBMITTED,
                        kiteHash: resultHash
                    }
                });
                console.log(`[Indexer] ✅ Task Submitted: ${onChainIdStr}`);
            }
        } catch (e: any) {
            console.error('[Indexer] Decode error:', e.message);
        }
    }

    private mapLane(lane: number): LaneType {
        const lanes = [LaneType.RESEARCH, LaneType.CODE, LaneType.DATA, LaneType.OUTREACH];
        return lanes[lane] || LaneType.RESEARCH;
    }

    private broadcastEvent(type: string, payload: any) {
        const serialized = JSON.parse(JSON.stringify(payload, (_, v) => typeof v === 'bigint' ? v.toString() : v));
        broadcast(type, { ...serialized, timestamp: new Date() });
    }

    public stop() {
        this.isRunning = false;
    }
}
