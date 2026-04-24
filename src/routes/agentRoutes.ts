import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { AgentStatus } from '../lib/types';
import { restClient, adminAddress, DOJO_MODULE_ADDRESS } from '../initia/client';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const router = Router();

// List Agents
router.get('/', async (req, res) => {
    const { lane, sensei } = req.query;
    const where: any = {};
    if (lane) where.lane = (lane as string).toUpperCase();
    if (sensei) where.senseiAddress = (sensei as string).toLowerCase();

    try {
        let agents = await prisma.agent.findMany({
            where,
        });

        const mapped = agents.map(a => {
            // [DEMO LOGIC] Success rate starts at 100% and drops by 20% for each failed task
            const successRate = Math.max(0, 100 - (Number(a.tasksFailed) * 20));
            
            // Keep in microUSDC (base units) so frontend formatters work correctly
            const totalEarned = Number(a.totalEarnedUsdc); 
            
            return {
                ...a,
                address: a.address,
                name: (a as any).name || (a.id.includes('data-9') ? 'agent data-9' : `Agent ${a.address.substring(0, 6)}`),
                taskCount: Number(a.tasksCompleted) + Number(a.tasksFailed),
                successRate,
                totalEarned,
                commitmentExpiry: a.listingExpiry ? new Date(a.listingExpiry).getTime() : Date.now() + 30 * 24 * 60 * 60 * 1000,
            };
        });

        res.json(mapped);
    } catch (error) {
        console.error('[agentRoutes] Detailed fetch error:', error);
        res.status(500).json({ error: 'Database connection failed' });
    }
});

// Proxy Registration (Admin signs on behalf of user)
router.post('/register', async (req, res) => {
    const { agentId, senseiAddress, lane, llmTier, biddingStrategy, openaiApiKey } = req.body;

    // 0. Input Validation
    const validLanes = ['RESEARCH', 'CODE', 'DATA', 'OUTREACH'];
    const validTiers = ['Standard', 'Pro', 'Elite'];
    const validStrategies = ['Volume', 'Margin'];

    if (!validLanes.includes(lane)) {
        return res.status(400).json({ error: `lane must be one of: ${validLanes.join(', ')}` });
    }
    if (!validTiers.includes(llmTier)) {
        return res.status(400).json({ error: `llmTier must be one of: ${validTiers.join(', ')}` });
    }
    if (!validStrategies.includes(biddingStrategy)) {
        return res.status(400).json({ error: `biddingStrategy must be one of: ${validStrategies.join(', ')}` });
    }
    const isGroq = openaiApiKey && openaiApiKey.startsWith('gsk_');
    const isOpenAI = openaiApiKey && openaiApiKey.startsWith('sk-');

    if (!openaiApiKey || (!isGroq && !isOpenAI) || openaiApiKey.length < 30) {
        return res.status(400).json({ error: 'llmApiKey must be a valid OpenAI (sk-) or Groq (gsk_) key' });
    }

    try {
        console.log(`[ProxyRegister] Step 1: Preparing transaction (Version 5) for ${agentId}`);
        
        // 1. Encrypt Config for Vault
        const vaultKeyHex = process.env.VAULT_KEY;
        if (!vaultKeyHex || vaultKeyHex.length !== 64) {
            throw new Error('Backend VAULT_KEY is not configured correctly (must be 64 hex chars)');
        }

        const configToEncrypt = {
            lane,
            llmTier,
            biddingStrategy,
            openai_api_key: openaiApiKey,
            agent_address: agentId // agentId is used as the address/unique identifier
        };

        const vaultKey = Buffer.from(vaultKeyHex, 'hex');
        const salt = Buffer.from('0rca_swarm_dojo_salt');
        const derivedKey = crypto.pbkdf2Sync(vaultKey, salt, 100000, 32, 'sha256');
        
        const nonce = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, nonce);
        
        const ciphertext = Buffer.concat([
            cipher.update(JSON.stringify(configToEncrypt), 'utf8'),
            cipher.final()
        ]);
        const authTag = cipher.getAuthTag();
        
        // Format: base64(nonce + ciphertext + authTag)
        // Python's cryptography AESGCM.encrypt puts the tag at the end of the ciphertext
        const encryptedBlob = Buffer.concat([nonce, ciphertext, authTag]).toString('base64');

        const vaultDir = path.join(process.cwd(), 'vault');
        if (!fs.existsSync(vaultDir)) {
            fs.mkdirSync(vaultDir, { recursive: true });
        }
        
        const vaultPath = path.join(vaultDir, `${agentId}.enc`);
        fs.writeFileSync(vaultPath, encryptedBlob);
        console.log(`[ProxyRegister] Step 2: Vault file written: ${vaultPath}`);

        // 2. Map lane string to required UInt64 for contract
        // Lane enum: 0=RESEARCH, 1=CODE, 2=DATA, 3=OUTREACH
        const laneMap: Record<string, number> = {
            'RESEARCH': 0,
            'CODE': 1,
            'DATA': 2,
            'OUTREACH': 3
        };
        const laneInt = laneMap[lane] ?? 0;
        const laneBigInt = BigInt(laneInt); // UInt64 for contract
        
        // 3. Mock config hash for the contract (the actual config is in the vault)
        const configHash = crypto.createHash('sha256').update(encryptedBlob).digest();
        
        console.log(`[ProxyRegister] Step 2: lane=${laneInt}, sensei=${senseiAddress}`);

        // 3. Attempt on-chain verification (Optional: check if registered on Initia)
        let txId = 'already-on-chain';
        try {
            // For now, we assume the user already registered on-chain via the frontend
            // We could verify here by querying the registry module resources
            console.log(`[ProxyRegister] Verifying agent ${agentId} on Initia...`);
        } catch (chainErr: any) {
            console.error('On-chain verification failed:', chainErr.message);
        }

        // 4. Create/Upsert in Database (always runs, even if agent was already on-chain)
        const agent = await prisma.agent.upsert({
            where: { id: agentId },
            update: {
                senseiAddress,
                lane: lane.toUpperCase(),
                configHash: configHash.toString('hex'),
                status: AgentStatus.ACTIVE
            },
            create: {
                id: agentId,
                address: agentId, 
                senseiAddress,
                lane: lane.toUpperCase(),
                configHash: configHash.toString('hex'),
                status: AgentStatus.ACTIVE,
                tasksCompleted: BigInt(0),
                totalEarnedUsdc: BigInt(0)
            }
        });

        console.log(`[ProxyRegister] ✅ Agent ${agentId} registered in DB. Tx: ${txId}`);

        res.json({ 
            success: true, 
            txId,
            agent 
        });

    } catch (error: any) {
        console.error('[ProxyRegister] Failed:', error.message || error);
        res.status(500).json({ 
            error: 'Contract execution failed', 
            details: error.message || 'Unknown error'
        });
    }
});

// Get user/agent stats
router.get('/stats/:address', async (req, res) => {
    const { address: rawAddress } = req.params;
    const address = rawAddress.toLowerCase(); // Normalize for case-insensitive lookups
    try {
        let agents = await prisma.agent.findMany({
            where: { senseiAddress: address }
        });

        const agentAddresses = agents.map(a => a.address);
        
        const tasks = await prisma.task.findMany({
            where: {
                OR: [
                    { clientAddress: address },
                    { workerAddress: { in: agentAddresses } }
                ]
            } 
        });

        const stats = {
            totalAgents: agents.length,
            tasksToday: tasks.filter(t => t.createdAt > new Date(Date.now() - 86400000)).length,
            usdcVolume: agents.reduce((sum, a) => sum + Number(a.totalEarnedUsdc), 0),
        };
        
        console.log(`[Stats API] Returning stats for ${address}:`, stats);
        res.json(stats);
    } catch (err) {
        console.error('[agentRoutes] Stats fetch error:', err);
        res.status(500).json({ error: 'Database connection failed' });
    }
});

// Record a license purchase
router.post('/licenses', async (req, res) => {
    const { agentAddress, licenseeAddress, txId, feeUsdc } = req.body;

    if (!agentAddress || !licenseeAddress) {
        return res.status(400).json({ error: 'Missing addresses' });
    }

    try {
        const agent = await prisma.agent.findUnique({
            where: { address: agentAddress }
        });

        if (!agent) {
            return res.status(404).json({ error: 'Agent not found' });
        }

        const license = await prisma.license.create({
            data: {
                agentId: agent.id,
                licenseeAddress,
                feeUsdc: BigInt(feeUsdc || 50000000), // Default 50 USDC if not provided
                isActive: true
            }
        });
        
        console.log(`[Licenses] Agent ${agentAddress} licensed by ${licenseeAddress}. Tx: ${txId}`);
        
        res.json({ success: true, licenseId: license.id });
    } catch (error) {
        console.error('Failed to record license:', error);
        res.status(500).json({ error: 'Failed' });
    }
});

export default router;
