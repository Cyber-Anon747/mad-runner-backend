// 🎮 MAD RUNNER - Production Backend (SECURE VERSION)
// ALL SECRETS IN ENVIRONMENT VARIABLES - SAFE TO UPLOAD TO GITHUB

const TelegramBot = require('node-telegram-bot-api');
const { Connection, PublicKey, Keypair, Transaction, sendAndConfirmTransaction } = require('@solana/web3.js');
const { TOKEN_PROGRAM_ID, getAssociatedTokenAddress, createAssociatedTokenAccountInstruction, createTransferInstruction } = require('@solana/spl-token');
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

// ============ CONFIGURATION FROM ENVIRONMENT VARIABLES ============
// These are set in Railway dashboard - NOT in code!

const BOT_TOKEN = process.env.BOT_TOKEN; // Set in Railway
const MAD_TOKEN_MINT = new PublicKey(process.env.MAD_TOKEN_MINT || '9ZgczAsUSUquKjKQ3DbvhykponquoHUsxuedEJBhMAD');
const SOLANA_RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const WEB_APP_URL = process.env.WEB_APP_URL || 'https://maddegen.art/game/';
const WALLET_PRIVATE_KEY = process.env.WALLET_PRIVATE_KEY; // JSON array as string
const PORT = process.env.PORT || 3000;

// Token decimals for pump.fun token
const TOKEN_DECIMALS = 6; // Changed from 9 to 6 for pump.fun

// Prize tiers
const PRIZE_TIERS = {
  50: 5000,
  30: 2500,
  20: 1000,
  10: 500,
  5: 250,
  1: 100
};

// ============ VALIDATE ENVIRONMENT VARIABLES ============
if (!BOT_TOKEN) {
  console.error('❌ ERROR: BOT_TOKEN not set in environment variables!');
  console.log('Set it in Railway dashboard → Variables tab');
  process.exit(1);
}

if (!WALLET_PRIVATE_KEY) {
  console.error('❌ ERROR: WALLET_PRIVATE_KEY not set in environment variables!');
  console.log('Set it in Railway dashboard → Variables tab');
  process.exit(1);
}

// ============ INITIALIZE ============
const bot = new TelegramBot(BOT_TOKEN, { polling: true });
const connection = new Connection(SOLANA_RPC, 'confirmed');
const app = express();

// CORS - Allow maddegen.art
app.use(cors({
  origin: ['https://maddegen.art', 'https://www.maddegen.art', 'http://localhost:3000'],
  credentials: true
}));

app.use(bodyParser.json());

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    tokenDecimals: TOKEN_DECIMALS,
    tokenMint: MAD_TOKEN_MINT.toString()
  });
});

// Load wallet from environment variable
let botWallet;
try {
  const secretKey = Uint8Array.from(JSON.parse(WALLET_PRIVATE_KEY));
  botWallet = Keypair.fromSecretKey(secretKey);
  console.log(`🤖 Bot Wallet: ${botWallet.publicKey.toString()}`);
} catch (error) {
  console.error('❌ Failed to load wallet:', error.message);
  console.log('⚠️  Check WALLET_PRIVATE_KEY format in Railway variables');
  process.exit(1);
}

// ============ DATA STORAGE ============
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
const WALLETS_FILE = path.join(DATA_DIR, 'wallets.txt');
const SCORES_FILE = path.join(DATA_DIR, 'scores.json');

const userWallets = new Map();
const userScores = new Map();
const pendingRewards = new Map();

function loadWallets() {
  try {
    if (fs.existsSync(WALLETS_FILE)) {
      const data = fs.readFileSync(WALLETS_FILE, 'utf-8');
      const lines = data.split('\n').filter(line => line.trim());
      lines.forEach(line => {
        const [userId, wallet] = line.split(':');
        if (userId && wallet) {
          userWallets.set(parseInt(userId), wallet.trim());
        }
      });
      console.log(`📁 Loaded ${userWallets.size} wallets`);
    } else {
      fs.writeFileSync(WALLETS_FILE, '', { flag: 'w' });
      console.log('📁 Created wallets.txt');
    }
  } catch (error) {
    console.error('Error loading wallets:', error);
  }
}

function saveWallet(userId, walletAddress) {
  try {
    if (!userWallets.has(userId)) {
      userWallets.set(userId, walletAddress);
      fs.appendFileSync(WALLETS_FILE, `${userId}:${walletAddress}\n`);
      console.log(`💾 Saved wallet for user ${userId}`);
    }
  } catch (error) {
    console.error('Error saving wallet:', error);
  }
}

function getUserWallet(userId) {
  return userWallets.get(userId);
}

function loadScores() {
  try {
    if (fs.existsSync(SCORES_FILE)) {
      const data = JSON.parse(fs.readFileSync(SCORES_FILE, 'utf-8'));
      Object.entries(data).forEach(([userId, scoreData]) => {
        userScores.set(parseInt(userId), scoreData);
      });
      console.log(`🏆 Loaded ${userScores.size} player scores`);
    } else {
      saveScores();
    }
  } catch (error) {
    console.error('Error loading scores:', error);
  }
}

function saveScores() {
  try {
    const data = {};
    userScores.forEach((scoreData, userId) => {
      data[userId] = scoreData;
    });
    fs.writeFileSync(SCORES_FILE, JSON.stringify(data, null, 2));
  } catch (error) {
    console.error('Error saving scores:', error);
  }
}

function updateUserScore(userId, username, score, madTokens) {
  let userData = userScores.get(userId) || {
    username,
    highScore: 0,
    totalMadCollected: 0,
    gamesPlayed: 0,
    totalRewardsEarned: 0
  };

  userData.username = username;
  userData.gamesPlayed += 1;
  userData.totalMadCollected += madTokens;
  
  if (score > userData.highScore) {
    userData.highScore = score;
  }

  userScores.set(userId, userData);
  saveScores();
  
  return userData;
}

loadWallets();
loadScores();

// ============ REWARD CALCULATION ============
function calculateReward(madTokens) {
  for (const [threshold, reward] of Object.entries(PRIZE_TIERS).sort((a, b) => b[0] - a[0])) {
    if (madTokens >= parseInt(threshold)) {
      return reward;
    }
  }
  return 0;
}

// ============ API ENDPOINTS ============

app.post('/api/submit-score', async (req, res) => {
  try {
    const { userId, username, score, madTokens } = req.body;

    if (!userId || score === undefined || madTokens === undefined) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    console.log(`📊 Score submitted: User ${userId} (${username}) - Score: ${score}, MAD: ${madTokens}`);

    const userData = updateUserScore(userId, username, score, madTokens);
    const reward = calculateReward(madTokens);

    if (reward > 0) {
      pendingRewards.set(userId, {
        score,
        madTokens,
        reward,
        timestamp: Date.now()
      });

      try {
        const wallet = getUserWallet(userId);
        if (wallet && botWallet) {
          await bot.sendMessage(userId, 
            `🎮 EPIC RUN! 🎮\n\n` +
            `Score: ${score}\n` +
            `💎 MAD Collected: ${madTokens}\n` +
            `🏆 Reward: ${reward} MAD\n\n` +
            `Sending tokens now... 💸`
          );

          const txSignature = await sendMADTokens(wallet, reward);
          
          userData.totalRewardsEarned += reward;
          userScores.set(userId, userData);
          saveScores();
          pendingRewards.delete(userId);

          await bot.sendMessage(userId,
            `✅ ${reward} MAD sent!\n\n` +
            `Tx: ${txSignature.slice(0, 8)}...${txSignature.slice(-8)}`
          );

          console.log(`✅ Reward sent to user ${userId}: ${reward} MAD`);
        } else {
          await bot.sendMessage(userId,
            `🎮 EPIC RUN! 🎮\n\n` +
            `Score: ${score}\n` +
            `💎 MAD Collected: ${madTokens}\n` +
            `🏆 Reward: ${reward} MAD\n\n` +
            `⚠️ Set your wallet with /wallet to claim!`
          );
        }
      } catch (error) {
        console.error('Error sending notification:', error);
      }
    }

    res.json({ 
      success: true, 
      reward,
      highScore: userData.highScore,
      totalRewards: userData.totalRewardsEarned
    });

  } catch (error) {
    console.error('Error submitting score:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/leaderboard', (req, res) => {
  const leaderboard = Array.from(userScores.entries())
    .map(([userId, data]) => ({
      userId,
      username: data.username,
      highScore: data.highScore,
      totalMadCollected: data.totalMadCollected,
      gamesPlayed: data.gamesPlayed,
      totalRewardsEarned: data.totalRewardsEarned
    }))
    .sort((a, b) => b.highScore - a.highScore)
    .slice(0, 50);

  res.json(leaderboard);
});

app.get('/api/stats/:userId', (req, res) => {
  const userId = parseInt(req.params.userId);
  const userData = userScores.get(userId);

  if (!userData) {
    return res.json({
      username: 'Player',
      highScore: 0,
      totalMadCollected: 0,
      gamesPlayed: 0,
      totalRewardsEarned: 0,
      rank: 0
    });
  }

  const leaderboard = Array.from(userScores.entries())
    .sort((a, b) => b[1].highScore - a[1].highScore);
  
  const rank = leaderboard.findIndex(([id]) => id === userId) + 1;

  res.json({
    ...userData,
    rank
  });
});

// ============ TELEGRAM BOT ============

bot.onText(/\/start/, (msg) => {
  const userId = msg.from.id;
  const firstName = msg.from.first_name;
  
  const keyboard = {
    inline_keyboard: [
      [{ text: '🎮 PLAY MAD RUNNER', web_app: { url: WEB_APP_URL } }],
      [{ text: '🏆 Leaderboard', callback_data: 'leaderboard' }],
      [{ text: '📊 My Stats', callback_data: 'mystats' }]
    ]
  };

  const welcomeMsg = 
    `🎮 WELCOME TO MAD RUNNER ${firstName}! 🎮\n\n` +
    `The most INSANE endless runner on Telegram!\n\n` +
    `💰 EARN REAL MAD TOKENS\n` +
    `🏃 Dodge obstacles & collect coins\n` +
    `🏆 Compete on the leaderboard\n\n` +
    `💎 REWARDS:\n` +
    `50+ coins = 5,000 MAD\n` +
    `30+ coins = 2,500 MAD\n` +
    `20+ coins = 1,000 MAD\n` +
    `10+ coins = 500 MAD\n` +
    `5+ coins = 250 MAD\n` +
    `1+ coins = 100 MAD\n\n` +
    `Set your wallet to receive rewards!\n` +
    `/wallet YOUR_ADDRESS`;

  bot.sendMessage(msg.chat.id, welcomeMsg, { reply_markup: keyboard });
});

bot.onText(/\/play/, (msg) => {
  const keyboard = {
    inline_keyboard: [[
      { text: '🚀 PLAY NOW', web_app: { url: WEB_APP_URL } }
    ]]
  };

  bot.sendMessage(msg.chat.id, '🎮 Ready to run? Tap below to play!', { 
    reply_markup: keyboard 
  });
});

bot.onText(/\/wallet (.+)/, async (msg, match) => {
  const userId = msg.from.id;
  const username = msg.from.username || msg.from.first_name;
  const walletAddress = match[1].trim();

  try {
    new PublicKey(walletAddress);
    saveWallet(userId, walletAddress);
    
    const pending = pendingRewards.get(userId);
    if (pending && botWallet) {
      bot.sendMessage(msg.chat.id, 
        `✅ Wallet saved!\n\n` +
        `You have a pending reward of ${pending.reward} MAD!\n` +
        `Sending now... 💸`
      );

      try {
        const sig = await sendMADTokens(walletAddress, pending.reward);
        const userData = userScores.get(userId);
        if (userData) {
          userData.totalRewardsEarned += pending.reward;
          userScores.set(userId, userData);
          saveScores();
        }
        
        bot.sendMessage(msg.chat.id, 
          `✅ ${pending.reward} MAD sent!\n\n` +
          `Tx: ${sig.slice(0, 8)}...${sig.slice(-8)}`
        );
        pendingRewards.delete(userId);
      } catch (error) {
        bot.sendMessage(msg.chat.id, `❌ Error sending tokens: ${error.message}`);
      }
    } else {
      bot.sendMessage(msg.chat.id, 
        `✅ Wallet saved for @${username}!\n` +
        `💰 ${walletAddress.slice(0, 4)}...${walletAddress.slice(-4)}\n\n` +
        `You're ready to earn MAD! 🚀`
      );
    }
  } catch {
    bot.sendMessage(msg.chat.id, '❌ Invalid Solana wallet address!');
  }
});

bot.onText(/\/wallet$/, (msg) => {
  const userId = msg.from.id;
  const wallet = getUserWallet(userId);
  
  if (wallet) {
    bot.sendMessage(msg.chat.id, `💰 Your wallet: ${wallet}\n\nTo change: /wallet NEW_ADDRESS`);
  } else {
    bot.sendMessage(msg.chat.id, `❌ No wallet set!\n\nUse: /wallet YOUR_SOLANA_ADDRESS`);
  }
});

bot.onText(/\/leaderboard/, async (msg) => {
  const leaderboard = Array.from(userScores.entries())
    .map(([userId, data]) => ({ userId, ...data }))
    .sort((a, b) => b.highScore - a.highScore)
    .slice(0, 10);

  if (leaderboard.length === 0) {
    return bot.sendMessage(msg.chat.id, '📊 No scores yet! Be the first to play!');
  }

  let leaderboardMsg = `🏆 MAD RUNNER LEADERBOARD 🏆\n\n`;
  
  leaderboard.forEach((player, idx) => {
    const medals = ['🥇', '🥈', '🥉'];
    const medal = idx < 3 ? medals[idx] : `${idx + 1}.`;
    leaderboardMsg += `${medal} @${player.username}\n`;
    leaderboardMsg += `   🎯 ${player.highScore} | 💎 ${player.totalMadCollected} | 🎮 ${player.gamesPlayed} games\n\n`;
  });

  bot.sendMessage(msg.chat.id, leaderboardMsg);
});

bot.onText(/\/mystats/, (msg) => {
  const userId = msg.from.id;
  const userData = userScores.get(userId);

  if (!userData) {
    const keyboard = {
      inline_keyboard: [[
        { text: '🎮 PLAY NOW', web_app: { url: WEB_APP_URL } }
      ]]
    };
    return bot.sendMessage(msg.chat.id, '❌ No stats yet! Start playing!', { 
      reply_markup: keyboard 
    });
  }

  const leaderboard = Array.from(userScores.entries())
    .sort((a, b) => b[1].highScore - a[1].highScore);
  const rank = leaderboard.findIndex(([id]) => id === userId) + 1;

  const statsMsg = 
    `📊 YOUR MAD RUNNER STATS 📊\n\n` +
    `👤 @${userData.username}\n` +
    `🏅 Rank: #${rank}\n` +
    `🎯 High Score: ${userData.highScore}\n` +
    `💎 Total MAD Collected: ${userData.totalMadCollected}\n` +
    `🎮 Games Played: ${userData.gamesPlayed}\n` +
    `💰 Total Rewards: ${userData.totalRewardsEarned} MAD`;

  bot.sendMessage(msg.chat.id, statsMsg);
});

bot.on('callback_query', async (query) => {
  const userId = query.from.id;
  const data = query.data;

  if (data === 'leaderboard') {
    const leaderboard = Array.from(userScores.entries())
      .map(([userId, data]) => ({ userId, ...data }))
      .sort((a, b) => b.highScore - a.highScore)
      .slice(0, 10);

    if (leaderboard.length === 0) {
      return bot.answerCallbackQuery(query.id, { text: 'No scores yet!' });
    }

    let leaderboardMsg = `🏆 TOP 10 PLAYERS 🏆\n\n`;
    
    leaderboard.forEach((player, idx) => {
      const medals = ['🥇', '🥈', '🥉'];
      const medal = idx < 3 ? medals[idx] : `${idx + 1}.`;
      leaderboardMsg += `${medal} @${player.username} - ${player.highScore}\n`;
    });

    bot.sendMessage(query.message.chat.id, leaderboardMsg);
    bot.answerCallbackQuery(query.id);
  }

  if (data === 'mystats') {
    const userData = userScores.get(userId);

    if (!userData) {
      return bot.answerCallbackQuery(query.id, { 
        text: 'No stats yet! Start playing!',
        show_alert: true 
      });
    }

    const leaderboard = Array.from(userScores.entries())
      .sort((a, b) => b[1].highScore - a[1].highScore);
    const rank = leaderboard.findIndex(([id]) => id === userId) + 1;

    const statsMsg = 
      `📊 YOUR STATS 📊\n\n` +
      `🏅 Rank: #${rank}\n` +
      `🎯 High Score: ${userData.highScore}\n` +
      `💎 MAD Collected: ${userData.totalMadCollected}\n` +
      `🎮 Games: ${userData.gamesPlayed}\n` +
      `💰 Rewards: ${userData.totalRewardsEarned} MAD`;

    bot.sendMessage(query.message.chat.id, statsMsg);
    bot.answerCallbackQuery(query.id);
  }
});

// ============ TOKEN TRANSFER ============

async function sendMADTokens(recipientAddress, amount) {
  if (!botWallet) {
    throw new Error('Bot wallet not configured');
  }

  try {
    const recipientPubkey = new PublicKey(recipientAddress);
    
    const fromTokenAccount = await getAssociatedTokenAddress(
      MAD_TOKEN_MINT,
      botWallet.publicKey
    );

    const toTokenAccount = await getAssociatedTokenAddress(
      MAD_TOKEN_MINT,
      recipientPubkey
    );

    const transaction = new Transaction();

    const accountInfo = await connection.getAccountInfo(toTokenAccount);
    
    if (!accountInfo) {
      transaction.add(
        createAssociatedTokenAccountInstruction(
          botWallet.publicKey,
          toTokenAccount,
          recipientPubkey,
          MAD_TOKEN_MINT
        )
      );
    }

    // Use 6 decimals for pump.fun token
    transaction.add(
      createTransferInstruction(
        fromTokenAccount,
        toTokenAccount,
        botWallet.publicKey,
        amount * Math.pow(10, TOKEN_DECIMALS),
        [],
        TOKEN_PROGRAM_ID
      )
    );

    const signature = await sendAndConfirmTransaction(connection, transaction, [botWallet]);
    console.log(`✅ Sent ${amount} MAD tokens (6 decimals): ${signature}`);
    return signature;
  } catch (error) {
    console.error('❌ Token transfer failed:', error);
    throw error;
  }
}

// ============ START SERVER ============

app.listen(PORT, '0.0.0.0', () => {
  console.log('\n🎮 MAD RUNNER Backend Starting...');
  console.log(`🤖 Bot Wallet: ${botWallet.publicKey.toString()}`);
  console.log(`💰 MAD Token: ${MAD_TOKEN_MINT.toString()}`);
  console.log(`🔢 Token Decimals: ${TOKEN_DECIMALS} (pump.fun format)`);
  console.log(`🌐 Web App URL: ${WEB_APP_URL}`);
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📁 Data directory: ${DATA_DIR}`);
  console.log(`🎯 Prize Tiers:`, PRIZE_TIERS);
  console.log('\n✅ System is LIVE!\n');
});

bot.on('polling_error', (error) => {
  console.error('Polling error:', error.code);
});
