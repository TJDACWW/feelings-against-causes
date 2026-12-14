import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getDatabase, ref, set, get, update, remove, onValue, runTransaction, onDisconnect } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";
import { blackCardDecks, LEVEL_ORDER, getWhitePoolForLevel, findWhiteCardObj, getAllBlackCards, getBlackCardsForRoom } from "./cards.js";
import { initSoundPreference, toggleSoundPreference, playSfxSelect, playSfxDraw, playSfxPick, playSfxWinSplash, pickRandomWinnerSplash, triggerSingleCelebrationEffect } from "./effects.js";

const firebaseConfig = {
    apiKey: "AIzaSyB9NPPsvr9xe5kGWo0-AQwbQuiTsLz-CQE",
    authDomain: "feelings-against-causes.firebaseapp.com",
    databaseURL: "https://feelings-against-causes-default-rtdb.europe-west1.firebasedatabase.app",
    projectId: "feelings-against-causes",
    storageBucket: "feelings-against-causes.firebasestorage.app",
    messagingSenderId: "1002680596207",
    appId: "1:1002680596207:web:d5c997b545ca48ae398d1a"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

let myName = "";
let roomCode = "";
let isHost = false;
let currentHand = [];
let renderedHand = [];
let pendingDrawIndices = new Set();
let selectedBaseCard = null;
let latestRoomData = null;
let unsubscribeRoom = null;
let unsubscribeConn = null;
let timerInterval = null;
let expiredHandledTurnId = null;
let lastCelebratedTurnId = null;
let lastPickedSfxTurnId = null;
let lastCelebratedGameId = null;
let serverTimeOffset = 0;
let isActionBusy = false;

onValue(ref(db, ".info/serverTimeOffset"), (snap) => {
    serverTimeOffset = snap.val() || 0;
});

function serverNow() { return Date.now() + serverTimeOffset; }
function sanitizeName(raw) { return raw.replace(/[.#$\[\]\/'"\\<>]/g, '').trim(); }
function escHtml(str) {
    return String(str)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return code;
}

function shuffleArray(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function isPlayerOnline(roomData, playerName) {
    return roomData?.players?.[playerName]?.online !== false;
}

function getOnlinePlayers(roomData) {
    const players = roomData.players || {};
    return Object.keys(players).filter(p => players[p]?.online !== false);
}

function drawUniqueCardsFromRoom(roomData, count, excludeExtra = []) {
    const inHands = new Set(excludeExtra);
    Object.values(roomData.hands || {}).forEach(h => {
        if (Array.isArray(h)) h.forEach(w => inHands.add(w));
    });

    const levelLimit = roomData.settings?.levelLimit || 'B2';
    const allowedPool = getWhitePoolForLevel(levelLimit).map(c => c.base);
    const allowedSet = new Set(allowedPool);

    let deck = (roomData.deck || []).filter(w => allowedSet.has(w) && !inHands.has(w));
    if (deck.length < count) {
        const refill = shuffleArray(allowedPool.filter(w => !inHands.has(w) && !deck.includes(w)));
        deck = deck.concat(refill);
    }

    return { drawn: deck.slice(0, count), remainingDeck: deck.slice(count) };
}

function getEligibleCrowdVoters(roomData) {
    const submissions = roomData.submissions || {};
    const expected = roomData.blackCard?.expected || 'ing';
    const validSubmitters = Object.keys(submissions).filter(p => submissions[p]?.ending === expected);
    return Object.keys(roomData.players || {}).filter(p => {
        if (p === roomData.judge) return false;
        if (roomData.players[p]?.online === false) return false;
        return validSubmitters.some(s => s !== p);
    });
}

function finaliseTurnResultsInData(roomData) {
    const submissions = roomData.submissions || {};
    const expected = roomData.blackCard?.expected || 'ing';
    const validSubmitters = Object.keys(submissions).filter(p => submissions[p]?.ending === expected);

    const jPickName = roomData.judgePick;
    let judgeWinner = null;
    if (jPickName && roomData.players?.[jPickName] && submissions[jPickName]?.ending === expected) {
        roomData.players[jPickName].score = (roomData.players[jPickName].score || 0) + 5;
        judgeWinner = { name: jPickName, word: submissions[jPickName].word };
    }

    const votes = roomData.crowdVotes || {};
    const tally = {};
    Object.entries(votes).forEach(([voter, target]) => {
        if (voter !== target && validSubmitters.includes(target)) {
            tally[target] = (tally[target] || 0) + 1;
        }
    });

    let maxVotes = 0;
    Object.values(tally).forEach(cnt => { if (cnt > maxVotes) maxVotes = cnt; });

    let crowdWinners = [];
    let crowdPoints = 0;
    let crowdIsTie = false;

    if (maxVotes > 0) {
        const topPlayers = Object.keys(tally).filter(p => tally[p] === maxVotes);
        crowdIsTie = topPlayers.length > 1;
        crowdPoints = crowdIsTie ? 1 : 3;
        topPlayers.forEach(p => {
            if (roomData.players?.[p]) {
                roomData.players[p].score = (roomData.players[p].score || 0) + crowdPoints;
            }
            crowdWinners.push({ name: p, word: submissions[p].word, votes: maxVotes });
        });
    }

    roomData.roundResult = { judgeWinner, crowdWinners, crowdPoints, crowdIsTie, skipped: !judgeWinner };
    roomData.phase = 'round_end';
}

// ==========================================
// SESSION, PRESENCE, THEME, TEXT SIZE & SOUND
// ==========================================
function saveSession(name, code, hostStatus) {
    try { localStorage.setItem('fac_session', JSON.stringify({ name, code, host: hostStatus })); } catch(e){}
}
function getSavedSession() {
    try { return JSON.parse(localStorage.getItem('fac_session')); } catch(e){ return null; }
}

function attachPresence(code, name) {
    if (unsubscribeConn) { unsubscribeConn(); unsubscribeConn = null; }
    const connectedRef = ref(db, ".info/connected");
    const myOnlineRef = ref(db, `rooms/${code}/players/${name}/online`);

    unsubscribeConn = onValue(connectedRef, (snap) => {
        if (snap.val() === true) {
            onDisconnect(myOnlineRef).set(false).then(() => {
                set(myOnlineRef, true);
            }).catch(() => {});
        }
    });
}

window.toggleSound = function() {
    const enabled = toggleSoundPreference();
    document.getElementById('soundToggleBtn').innerText = enabled ? '🔊' : '🔇';
};

window.leaveRoom = function() {
    const codeToCheck = roomCode;
    const nameToRemove = myName;
    try { localStorage.removeItem('fac_session'); } catch(e){}
    if (unsubscribeRoom) { unsubscribeRoom(); unsubscribeRoom = null; }
    if (unsubscribeConn) { unsubscribeConn(); unsubscribeConn = null; }
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }

    if (codeToCheck && nameToRemove) {
        const myOnlineRef = ref(db, `rooms/${codeToCheck}/players/${nameToRemove}/online`);
        onDisconnect(myOnlineRef).cancel().catch(() => {});

        if (latestRoomData?.phase === 'lobby' && !isHost) {
            remove(ref(db, `rooms/${codeToCheck}/players/${nameToRemove}`)).finally(() => location.reload());
        } else {
            set(myOnlineRef, false).catch(() => {}).finally(() => location.reload());
        }
    } else {
        location.reload();
    }
};

window.changeTheme = function(themeName) {
    try { localStorage.setItem('fac_theme', themeName); } catch(e){}
    applyTheme(themeName);
};
function applyTheme(themeName) {
    const valid = ['slate', 'emerald', 'purple', 'sunset', 'parchment'].includes(themeName) ? themeName : 'slate';
    document.getElementById('bodyRoot').setAttribute('data-theme', valid);
    document.getElementById('themeSelector').value = valid;
}

window.changeTextSize = function(size) {
    try { localStorage.setItem('fac_text_size', size); } catch(e){}
    applyTextSize(size);
};
function applyTextSize(size) {
    const valid = ['normal', 'large', 'xlarge'].includes(size) ? size : 'normal';
    document.documentElement.setAttribute('data-text-size', valid);
    const sel = document.getElementById('textSizeSelector');
    if (sel) sel.value = valid;
}

function initApp() {
    let savedTheme = 'slate';
    let savedTextSize = 'normal';
    try {
        savedTheme = localStorage.getItem('fac_theme') || 'slate';
        savedTextSize = localStorage.getItem('fac_text_size') || 'normal';
    } catch(e){}
    applyTheme(savedTheme);
    applyTextSize(savedTextSize);

    const soundOn = initSoundPreference();
    document.getElementById('soundToggleBtn').innerText = soundOn ? '🔊' : '🔇';

    const session = getSavedSession();
    if(session && session.name && session.code) {
        const roomRef = ref(db, 'rooms/' + session.code);
        get(roomRef).then((snapshot) => {
            if(snapshot.exists() && snapshot.val().players?.[session.name]) {
                myName = session.name;
                roomCode = session.code;
                isHost = snapshot.val().host === session.name;
                enterRoomUI();
                attachPresence(roomCode, myName);
                listenToRoom();
            } else {
                try { localStorage.removeItem('fac_session'); } catch(e){}
            }
        });
    }
}

if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initApp);
} else {
    initApp();
}

// ==========================================
// LOBBY, SETTINGS & PRESENCE RESCUE
// ==========================================
window.createRoom = function() {
    myName = sanitizeName(document.getElementById('playerName').value);
    if(!myName) return alert("Please enter a valid name!");
    
    roomCode = generateRoomCode();
    isHost = true;

    const roomRef = ref(db, 'rooms/' + roomCode);
    set(roomRef, {
        host: myName,
        phase: 'lobby',
        settings: {
            levelLimit: 'B2',
            useAllBlackCards: false,
            rounds: 3,
            handSize: 5,
            timerEnabled: false,
            timerSeconds: 60
        },
        players: { [myName]: { score: 0, joinedAt: serverNow(), online: true } }
    }).then(() => {
        saveSession(myName, roomCode, true);
        enterRoomUI();
        attachPresence(roomCode, myName);
        listenToRoom();
    }).catch((err) => {
        console.error(err);
        alert("Could not create room. Please check your connection or database rules.");
    });
};

function finishJoin(hostStatus) {
    isHost = hostStatus;
    saveSession(myName, roomCode, isHost);
    enterRoomUI();
    attachPresence(roomCode, myName);
    listenToRoom();
}

window.joinRoom = function() {
    myName = sanitizeName(document.getElementById('playerName').value);
    roomCode = document.getElementById('roomCodeInput').value.trim().toUpperCase();
    if(!myName || roomCode.length !== 4) return alert("Enter a valid name and a 4-letter room code!");

    const roomRef = ref(db, 'rooms/' + roomCode);
    get(roomRef).then((snapshot) => {
        if (!snapshot.exists()) {
            return alert("Room not found! Check the 4-letter code.");
        }

        const existingData = snapshot.val();
        const alreadyInRoom = !!(existingData.players && existingData.players[myName]);

        if (alreadyInRoom) {
            return update(ref(db, `rooms/${roomCode}/players/${myName}`), { online: true }).then(() => {
                finishJoin(existingData.host === myName);
            });
        }

        if (existingData.phase === 'lobby') {
            return set(ref(db, `rooms/${roomCode}/players/${myName}`), {
                score: 0,
                joinedAt: serverNow(),
                online: true
            }).then(() => {
                finishJoin(existingData.host === myName);
            });
        }

        return runTransaction(roomRef, (roomData) => {
            const baseData = roomData || existingData;
            if (!baseData.players) baseData.players = {};
            if (!baseData.players[myName]) {
                baseData.players[myName] = { score: 0, joinedAt: serverNow(), online: true };
                if (!baseData.judgeOrder) baseData.judgeOrder = [];
                if (!baseData.judgeOrder.includes(myName)) baseData.judgeOrder.push(myName);
                const hSize = baseData.settings?.handSize || 5;
                const { drawn, remainingDeck } = drawUniqueCardsFromRoom(baseData, hSize);
                if (!baseData.hands) baseData.hands = {};
                baseData.hands[myName] = drawn;
                baseData.deck = remainingDeck;
            } else {
                baseData.players[myName].online = true;
            }
            return baseData;
        }).then((result) => {
            const finalData = result.snapshot?.val() || existingData;
            finishJoin(finalData.host === myName);
        });
    }).catch((err) => {
        console.error(err);
        alert("Could not join room. Please check your connection or database rules.");
    });
};

function enterRoomUI() {
    document.getElementById('screen-lobby').classList.add('hidden');
    document.getElementById('screen-room').classList.remove('hidden');
    document.getElementById('leaveBtn').classList.remove('hidden');
    document.getElementById('displayRoomCode').innerText = roomCode;
}

window.claimHost = function() {
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || !roomData.players?.[myName]) return;
        if (isPlayerOnline(roomData, roomData.host)) return;
        roomData.host = myName;
        return roomData;
    });
};

window.kickLobbyPlayer = function(targetPlayer) {
    if (!isHost || targetPlayer === myName) return;
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'lobby') return;
        if (!roomData.players?.[targetPlayer]) return;
        if (Object.keys(roomData.players).length <= 1) return;
        delete roomData.players[targetPlayer];
        return roomData;
    });
};

window.adjustSetting = function(key, delta) {
    if(!isHost || !latestRoomData || latestRoomData.phase !== 'lobby') return;
    const s = { ...(latestRoomData.settings || {}) };
    if (key === 'rounds') s.rounds = Math.min(10, Math.max(1, (s.rounds || 3) + delta));
    else if (key === 'handSize') s.handSize = Math.min(7, Math.max(2, (s.handSize || 5) + delta));
    else if (key === 'timerSeconds') s.timerSeconds = Math.min(120, Math.max(30, (s.timerSeconds || 60) + delta));
    update(ref(db, `rooms/${roomCode}/settings`), s);
};

window.toggleTimerSetting = function() {
    if(!isHost || !latestRoomData || latestRoomData.phase !== 'lobby') return;
    const cur = latestRoomData.settings?.timerEnabled || false;
    update(ref(db, `rooms/${roomCode}/settings`), { timerEnabled: !cur });
};

window.toggleLevelLimit = function() {
    if(!isHost || !latestRoomData || latestRoomData.phase !== 'lobby') return;
    const cur = latestRoomData.settings?.levelLimit || 'B2';
    const nextIdx = (LEVEL_ORDER.indexOf(cur) + 1) % LEVEL_ORDER.length;
    update(ref(db, `rooms/${roomCode}/settings`), { levelLimit: LEVEL_ORDER[nextIdx] });
};

window.toggleDeckMode = function() {
    if(!isHost || !latestRoomData || latestRoomData.phase !== 'lobby') return;
    const cur = latestRoomData.settings?.useAllBlackCards || false;
    update(ref(db, `rooms/${roomCode}/settings`), { useAllBlackCards: !cur });
};

function formatSeconds(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function showScreen(screenId) {
    ['screen-lobby', 'screen-room', 'screen-catvote', 'screen-game', 'screen-gameover'].forEach(id => {
        document.getElementById(id).classList.toggle('hidden', id !== screenId);
    });
}

function getNextOnlineJudgeInfo(data) {
    const players = data.players || {};
    const order = data.judgeOrder || Object.keys(players);
    if (order.length === 0) return { nextTurnIdx: 0, nextRound: data.currentRound || 1, nextJudge: '' };

    let nextTurnIdx = (data.turnIndex || 0);
    let nextRound = data.currentRound || 1;
    let found = false;

    for (let step = 1; step <= order.length; step++) {
        const prevIdx = nextTurnIdx;
        nextTurnIdx = (nextTurnIdx + 1) % order.length;
        if (nextTurnIdx <= prevIdx || order.length === 1) {
            nextRound += 1;
        }
        const cand = order[nextTurnIdx];
        if (players[cand] && players[cand].online !== false) {
            found = true;
            break;
        }
    }

    if (!found) {
        nextTurnIdx = ((data.turnIndex || 0) + 1) % order.length;
        nextRound = (data.currentRound || 1) + (nextTurnIdx <= (data.turnIndex || 0) ? 1 : 0);
    }

    return { nextTurnIdx, nextRound, nextJudge: order[nextTurnIdx] || '' };
}

// ==========================================
// REAL-TIME ROOM LISTENER
// ==========================================
function listenToRoom() {
    if (unsubscribeRoom) unsubscribeRoom();
    const roomRef = ref(db, 'rooms/' + roomCode);
    
    unsubscribeRoom = onValue(roomRef, (snapshot) => {
        const data = snapshot.val();
        if(!data) return;
        latestRoomData = data;
        isHost = data.host === myName;

        const players = data.players || {};
        const sortedPlayerNames = Object.keys(players).sort((a, b) => (players[a].joinedAt || 0) - (players[b].joinedAt || 0));

        const settings = data.settings || { levelLimit: 'B2', useAllBlackCards: false, rounds: 3, handSize: 5, timerEnabled: false, timerSeconds: 60 };
        document.getElementById('settingRoundsVal').innerText = settings.rounds || 3;
        document.getElementById('settingHandVal').innerText = settings.handSize || 5;
        document.getElementById('settingTimerVal').innerText = formatSeconds(settings.timerSeconds || 60);
        
        const lvl = settings.levelLimit || 'B2';
        const lvlBtn = document.getElementById('levelToggleBtn');
        const lvlPoolSize = getWhitePoolForLevel(lvl).length;
        lvlBtn.innerText = lvl;
        document.getElementById('levelLimitDesc').innerText = `Up to ${lvl} level (${lvlPoolSize} words)`;
        lvlBtn.classList.toggle('opacity-70', !isHost);
        lvlBtn.classList.toggle('pointer-events-none', !isHost);

        const allCardsMode = settings.useAllBlackCards || false;
        const dBtn = document.getElementById('deckModeToggleBtn');
        dBtn.innerText = allCardsMode ? 'All Cards' : 'Vote Theme';
        dBtn.className = allCardsMode
            ? "px-2.5 py-1.5 rounded-lg font-black text-[11px] uppercase tracking-wide border transition bg-emerald-600 border-emerald-500 text-white shrink-0"
            : "px-2.5 py-1.5 rounded-lg font-black text-[11px] uppercase tracking-wide border transition theme-panel shrink-0";
        document.getElementById('deckModeDesc').innerText = allCardsMode ? 'Use all scenario cards' : 'Vote 1 of 3 themes';
        dBtn.classList.toggle('opacity-70', !isHost);
        dBtn.classList.toggle('pointer-events-none', !isHost);

        const tBtn = document.getElementById('timerToggleBtn');
        tBtn.innerText = settings.timerEnabled ? 'ON' : 'OFF';
        tBtn.className = settings.timerEnabled
            ? "px-3 py-1.5 rounded-lg font-black text-xs uppercase tracking-wider border transition bg-amber-500 border-amber-400 text-slate-950 shrink-0"
            : "px-3 py-1.5 rounded-lg font-black text-xs uppercase tracking-wider border transition theme-panel shrink-0";
        tBtn.classList.toggle('opacity-70', !isHost);
        tBtn.classList.toggle('pointer-events-none', !isHost);

        document.getElementById('timerDurationRow').classList.toggle('hidden', !settings.timerEnabled);
        document.querySelectorAll('.host-ctrl').forEach(el => el.classList.toggle('hidden', !isHost));
        document.getElementById('hostSettingsHint').innerText = isHost ? 'You can edit' : 'Host controls';

        if (data.phase === 'lobby') {
            stopTimerLoop();
            renderedHand = [];
            currentHand = [];
            pendingDrawIndices = new Set();
            selectedBaseCard = null;
            showScreen('screen-room');

            const hostOffline = !isPlayerOnline(data, data.host);
            document.getElementById('claimHostBtn').classList.toggle('hidden', !hostOffline || isHost);

            const onlineCount = getOnlinePlayers(data).length;
            document.getElementById('playerCount').innerText = `${onlineCount} online / ${sortedPlayerNames.length}`;

            const listEl = document.getElementById('playerList');
            listEl.innerHTML = '';
            sortedPlayerNames.forEach(p => {
                const online = isPlayerOnline(data, p);
                const li = document.createElement('li');
                li.className = `py-1.5 flex justify-between items-center gap-2 ${online ? 'theme-text' : 'theme-muted opacity-60'}`;
                
                const leftSpan = document.createElement('span');
                leftSpan.innerHTML = `${online ? '🟢' : '🔴'} ${escHtml(p)} ${p === data.host ? '<span class="text-[10px] text-amber-500 font-bold">(Host)</span>' : ''}`;
                li.appendChild(leftSpan);

                if (isHost && p !== myName && !online) {
                    const kickBtn = document.createElement('button');
                    kickBtn.type = 'button';
                    kickBtn.className = "text-[10px] font-bold bg-rose-600/80 text-white px-2 py-0.5 rounded card-press shrink-0";
                    kickBtn.innerText = "Remove";
                    kickBtn.onclick = () => kickLobbyPlayer(p);
                    li.appendChild(kickBtn);
                } else {
                    const statusSpan = document.createElement('span');
                    statusSpan.className = "text-xs theme-muted font-mono shrink-0";
                    statusSpan.innerText = online ? 'Ready' : 'Offline';
                    li.appendChild(statusSpan);
                }
                listEl.appendChild(li);
            });

            document.getElementById('startBtn').classList.toggle('hidden', !isHost);
            document.getElementById('waitingText').classList.toggle('hidden', isHost);
            return;
        }

        if (data.phase === 'category_vote') {
            stopTimerLoop();
            showScreen('screen-catvote');
            renderCategoryVoteView(data);
            return;
        }

        if (data.phase === 'game_over') {
            stopTimerLoop();
            showScreen('screen-gameover');
            renderLeaderboard(players);
            const hostOffline = !isPlayerOnline(data, data.host);
            document.getElementById('playAgainBtn').classList.toggle('hidden', !(isHost || hostOffline));
            document.getElementById('waitingPlayAgainText').classList.toggle('hidden', isHost || hostOffline);

            const topScore = Math.max(...Object.values(players).map(p => p.score || 0));
            if (topScore > 0 && (players[myName]?.score || 0) === topScore && lastCelebratedGameId !== data.gameId) {
                lastCelebratedGameId = data.gameId;
                playSfxWinSplash();
                triggerSingleCelebrationEffect();
            }
            return;
        }

        showScreen('screen-game');
        document.getElementById('roundIndicator').innerText = `${data.currentRound || 1}/${settings.rounds}`;
        document.getElementById('currentJudge').innerText = data.judge || '';
        document.getElementById('currentScore').innerText = players[myName]?.score || 0;

        const judgeOffline = data.judge && !isPlayerOnline(data, data.judge);
        document.getElementById('judgeOfflineTag').classList.toggle('hidden', !judgeOffline);

        const catPill = document.getElementById('activeCategoryPill');
        if (data.selectedCategory && data.selectedCategory !== 'ALL' && blackCardDecks[data.selectedCategory]) {
            catPill.innerText = blackCardDecks[data.selectedCategory].title;
        } else {
            catPill.innerText = '🌐 All Cards';
        }

        const blackObj = data.blackCard || { text: '', expected: 'ing' };
        const formattedBlackCard = escHtml(blackObj.text || '').replace('_____', '<span class="inline-block min-w-[3.5rem] border-b-2 border-indigo-400 text-indigo-300 px-1 text-center font-mono">_____</span>');
        document.getElementById('blackCardText').innerHTML = formattedBlackCard;

        const judgeBadge = document.getElementById('judgeExpectedBadge');
        if (myName === data.judge) {
            const exp = (blackObj.expected || 'ing').toUpperCase();
            judgeBadge.innerText = exp === 'ED' ? 'Needs: -ED (Feeling)' : 'Needs: -ING (Cause)';
            judgeBadge.className = exp === 'ED'
                ? "text-[10px] uppercase font-black tracking-wider px-2.5 py-0.5 rounded-full border bg-indigo-950 border-indigo-400/60 text-indigo-200"
                : "text-[10px] uppercase font-black tracking-wider px-2.5 py-0.5 rounded-full border bg-emerald-950 border-emerald-400/60 text-emerald-200";
        } else {
            judgeBadge.className = "hidden";
        }

        const absentPlayingBanner = document.getElementById('absentJudgePlayingBanner');
        const showPlayingRescue = (data.phase === 'playing') && (myName !== data.judge) && (judgeOffline || isHost);
        absentPlayingBanner.classList.toggle('hidden', !showPlayingRescue);
        if (showPlayingRescue) {
            document.getElementById('absentJudgePlayingMsg').innerText = judgeOffline
                ? `Judge (${data.judge}) disconnected!`
                : `Host control: Judge (${data.judge}) stuck?`;
        }

        if (data.phase === 'playing' && settings.timerEnabled && data.turnDeadline) {
            startTimerLoop(data.turnDeadline, data.turnId);
        } else {
            stopTimerLoop();
        }

        const pView = document.getElementById('playerView');
        const cView = document.getElementById('crowdVoteView');
        const jView = document.getElementById('judgeView');
        const rView = document.getElementById('roundEndView');

        if (data.phase === 'round_end') {
            pView.classList.add('hidden');
            cView.classList.add('hidden');
            jView.classList.add('hidden');
            rView.classList.remove('hidden');

            const rr = data.roundResult || {};
            const jWin = rr.judgeWinner;
            const cWins = rr.crowdWinners || [];
            const wonJudge = jWin && jWin.name === myName;
            const wonCrowdMajority = !rr.crowdIsTie && cWins.some(c => c.name === myName);
            const wonCrowdTie = rr.crowdIsTie && cWins.some(c => c.name === myName);
            const isMajorWinner = wonJudge || wonCrowdMajority;

            const splashBox = document.getElementById('winnerSplashBox');
            const splashBanner = document.getElementById('winnerSplashBanner');
            const splashSub = document.getElementById('winnerSplashSub');

            if (rr.skipped && cWins.length === 0) {
                document.getElementById('judgeResultBlock').classList.add('hidden');
                document.getElementById('crowdResultBlock').classList.add('hidden');
                splashBox.classList.add('hidden');
            } else {
                if (jWin) {
                    document.getElementById('judgeResultBlock').classList.remove('hidden');
                    document.getElementById('winningWordText').innerText = jWin.word || '';
                    document.getElementById('winningSummaryLine').innerHTML = `<span class="text-emerald-500">${escHtml(jWin.name || '')}</span> wins 5 points!`;
                } else {
                    document.getElementById('judgeResultBlock').classList.add('hidden');
                }

                const crowdBlock = document.getElementById('crowdResultBlock');
                if (cWins.length > 0) {
                    crowdBlock.classList.remove('hidden');
                    const cTitle = document.getElementById('crowdResultTitle');
                    const cSum = document.getElementById('crowdResultSummary');
                    if (rr.crowdIsTie) {
                        cTitle.innerText = `🤝 Crowd Vote Tie (+1 pt each)`;
                        cSum.innerText = cWins.map(c => `${c.name} ("${c.word}")`).join(' & ');
                    } else {
                        cTitle.innerText = `⭐ Crowd Vote Winner (+3 pts)`;
                        cSum.innerText = `${cWins[0].name} with "${cWins[0].word}" (${cWins[0].votes} vote${cWins[0].votes > 1 ? 's' : ''})`;
                    }
                } else {
                    crowdBlock.classList.add('hidden');
                }

                if (isMajorWinner) {
                    splashBox.classList.remove('hidden');
                    const totalPtsWon = (wonJudge ? 5 : 0) + (wonCrowdMajority ? 3 : wonCrowdTie ? 1 : 0);
                    if (lastCelebratedTurnId !== data.turnId) {
                        lastCelebratedTurnId = data.turnId;
                        const splash = pickRandomWinnerSplash();
                        splashBanner.className = `bg-gradient-to-r ${splash.gradient} font-black text-sm tracking-wide py-2 px-3 rounded-xl shadow-lg animate-bounce`;
                        splashBanner.innerText = (wonJudge && wonCrowdMajority) ? "👑 DOUBLE WINNER! 👑" : splash.title;
                        splashSub.innerText = `You earned +${totalPtsWon} points this turn!`;
                        playSfxWinSplash();
                        triggerSingleCelebrationEffect();
                    }
                } else {
                    splashBox.classList.add('hidden');
                    if (lastPickedSfxTurnId !== data.turnId && (jWin || cWins.length > 0)) {
                        lastPickedSfxTurnId = data.turnId;
                        playSfxPick();
                    }
                }
            }

            const { nextRound, nextJudge } = getNextOnlineJudgeInfo(data);
            const isFinalTurnOfGame = nextRound > settings.rounds;
            const nextBtn = document.getElementById('nextTurnBtn');

            if (isFinalTurnOfGame) {
                nextBtn.innerText = 'See Final Scores ➔';
            } else if (judgeOffline) {
                nextBtn.innerText = `Judge Left • Pass Role to ${nextJudge} ➔`;
            } else {
                nextBtn.innerText = `Pass Judge Role to ${nextJudge} ➔`;
            }

            const canAdvance = (myName === data.judge) || judgeOffline;
            nextBtn.classList.toggle('hidden', !canAdvance);
            document.getElementById('waitingNextText').classList.toggle('hidden', canAdvance);
            document.getElementById('hostForcePassBtn').classList.toggle('hidden', !isHost || canAdvance);
            return;
        }

        rView.classList.add('hidden');

        if (data.phase === 'playing' && myName !== data.judge) {
            const newHand = data.hands?.[myName] || [];
            if (JSON.stringify(newHand) !== JSON.stringify(renderedHand)) {
                const newlyDrawn = new Set();
                newHand.forEach((word, idx) => {
                    if (renderedHand[idx] !== word) newlyDrawn.add(idx);
                });
                pendingDrawIndices = newlyDrawn;
                renderedHand = [...newHand];
                selectedBaseCard = null;
                if (newlyDrawn.size > 0 && !data.submissions?.[myName]) {
                    playSfxDraw(newlyDrawn.size);
                }
            }
            currentHand = newHand;
        }

        if (myName === data.judge) {
            pView.classList.add('hidden');
            cView.classList.add('hidden');
            jView.classList.remove('hidden');
            renderJudgeView(data);
        } else if (data.phase === 'judging') {
            pView.classList.add('hidden');
            jView.classList.add('hidden');
            cView.classList.remove('hidden');
            renderCrowdVoteView(data, judgeOffline);
        } else {
            jView.classList.add('hidden');
            cView.classList.add('hidden');
            pView.classList.remove('hidden');

            const mySub = data.submissions?.[myName];
            if (mySub) {
                showSubmittedUI(mySub.word, false);
            } else {
                const alreadyExchanged = !!(data.exchanged && data.exchanged[myName]);
                showActiveHandUI(alreadyExchanged);
                renderHandFan();
            }
        }
    });
}

// ==========================================
// TIMER
// ==========================================
function startTimerLoop(deadline, turnId) {
    if (timerInterval) clearInterval(timerInterval);
    const badge = document.getElementById('timerBadge');
    badge.classList.remove('hidden');

    const tick = () => {
        const remaining = Math.max(0, Math.ceil((deadline - serverNow()) / 1000));
        badge.innerText = formatSeconds(remaining);
        badge.className = remaining <= 10
            ? "bg-rose-600 text-white px-2 py-0.5 rounded-md font-mono font-black animate-pulse"
            : "bg-amber-500 text-slate-950 px-2 py-0.5 rounded-md font-mono font-black";

        if (remaining <= 0) {
            clearInterval(timerInterval);
            timerInterval = null;
            const onlinePlayers = getOnlinePlayers(latestRoomData || {});
            if (expiredHandledTurnId !== turnId && (myName === latestRoomData?.judge || isHost || onlinePlayers[0] === myName)) {
                expiredHandledTurnId = turnId;
                handleTimerExpired(turnId);
            }
        }
    };
    tick();
    timerInterval = setInterval(tick, 250);
}

function stopTimerLoop() {
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    document.getElementById('timerBadge').classList.add('hidden');
}

function handleTimerExpired(turnId) {
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'playing' || roomData.turnId !== turnId) return;
        roomData.phase = 'judging';
        return roomData;
    });
}

// ==========================================
// CATEGORY VOTE
// ==========================================
function launchFirstTurnWithCategory(roomData, catId) {
    const settings = roomData.settings || { timerEnabled: false, timerSeconds: 60 };
    const pool = (catId && catId !== 'ALL' && blackCardDecks[catId])
        ? blackCardDecks[catId].cards
        : getAllBlackCards();
    const firstBlack = shuffleArray(pool)[0];

    roomData.selectedCategory = catId;
    roomData.phase = 'playing';
    roomData.blackCard = firstBlack;
    roomData.usedBlackCards = [firstBlack.text];
    roomData.submissions = null;
    roomData.exchanged = null;
    roomData.judgePick = null;
    roomData.crowdVotes = null;
    roomData.roundResult = null;
    roomData.categoryTieCandidates = null;
    roomData.turnId = Date.now();
    roomData.turnDeadline = settings.timerEnabled ? (serverNow() + settings.timerSeconds * 1000) : null;
}

function resolveCategoryVotesInData(roomData) {
    const choices = roomData.categoryChoices || [];
    const votes = roomData.categoryVotes || {};
    const tally = {};
    choices.forEach(c => tally[c] = 0);
    Object.values(votes).forEach(cat => { if (tally[cat] !== undefined) tally[cat] += 1; });

    let maxVotes = 0;
    Object.values(tally).forEach(v => { if (v > maxVotes) maxVotes = v; });

    const topCats = maxVotes > 0 ? choices.filter(c => tally[c] === maxVotes) : [...choices];
    if (topCats.length === 1) launchFirstTurnWithCategory(roomData, topCats[0]);
    else roomData.categoryTieCandidates = topCats;
}

function renderCategoryVoteView(data) {
    const choices = data.categoryChoices || [];
    const votes = data.categoryVotes || {};
    const tieCandidates = data.categoryTieCandidates || null;
    const firstJudge = data.judgeOrder?.[0] || data.judge;
    const firstJudgeOffline = !isPlayerOnline(data, firstJudge);
    const hostOffline = !isPlayerOnline(data, data.host);
    const myVote = votes[myName] || null;
    const onlinePlayers = getOnlinePlayers(data);
    const totalVotesCast = Object.keys(votes).length;

    const eyebrow = document.getElementById('catVoteEyebrow');
    const title = document.getElementById('catVoteTitle');
    const sub = document.getElementById('catVoteSub');
    const list = document.getElementById('catVoteList');
    const lockBtn = document.getElementById('hostLockCatVotesBtn');

    list.innerHTML = '';

    if (tieCandidates && tieCandidates.length > 1) {
        const canBreakTie = (myName === firstJudge) || firstJudgeOffline;
        eyebrow.innerText = "Category Tie-Breaker";
        title.innerText = "It's a Tie!";
        sub.innerText = (myName === firstJudge)
            ? "As the First Judge, pick the winning category:"
            : firstJudgeOffline
                ? `First Judge (${firstJudge}) left — any player can break the tie:`
                : `Waiting for First Judge (${firstJudge}) to break the tie...`;
        lockBtn.classList.add('hidden');

        tieCandidates.forEach(catId => {
            const deck = blackCardDecks[catId];
            if (!deck) return;
            const count = Object.values(votes).filter(v => v === catId).length;

            const card = document.createElement(canBreakTie ? 'button' : 'div');
            if (canBreakTie) card.type = 'button';
            card.className = `w-full p-3.5 rounded-2xl border-2 text-left flex flex-col justify-between gap-2 transition ${
                canBreakTie ? 'theme-inset hover:opacity-90 border-amber-500 card-press cursor-pointer' : 'theme-inset opacity-85'
            }`;
            card.innerHTML = `
                <div class="min-w-0">
                    <p class="font-black text-sm theme-text">${escHtml(deck.title)}</p>
                    <p class="text-[11px] theme-muted mt-0.5">${escHtml(deck.desc)} (${count} vote${count === 1 ? '' : 's'})</p>
                </div>
                ${canBreakTie ? '<span class="self-end bg-amber-500 text-slate-950 px-3 py-1 rounded-lg text-xs font-black uppercase">Choose</span>' : ''}
            `;
            if (canBreakTie) card.onclick = () => breakCategoryTie(catId);
            list.appendChild(card);
        });
        return;
    }

    eyebrow.innerText = "Choose Scenario Theme";
    title.innerText = "Vote for a Category";
    sub.innerText = myVote
        ? `Vote recorded! Waiting for others (${totalVotesCast}/${onlinePlayers.length})...`
        : `Pick 1 of these 3 decks (${totalVotesCast}/${onlinePlayers.length} voted):`;

    choices.forEach(catId => {
        const deck = blackCardDecks[catId];
        if (!deck) return;
        const count = Object.values(votes).filter(v => v === catId).length;
        const isMyVote = (myVote === catId);

        const btn = document.createElement(myVote ? 'div' : 'button');
        if (!myVote) btn.type = 'button';
        btn.className = `w-full p-3.5 rounded-2xl border-2 text-left flex md:flex-col justify-between md:items-start items-center gap-2 transition ${
            isMyVote
                ? 'theme-inset border-emerald-500 ring-2 ring-emerald-500/30'
                : myVote ? 'theme-inset opacity-75' : 'theme-inset border-white/15 card-press cursor-pointer'
        }`;
        btn.innerHTML = `
            <div class="min-w-0">
                <p class="font-black text-sm theme-text">${escHtml(deck.title)}</p>
                <p class="text-[11px] theme-muted mt-0.5">${escHtml(deck.desc)}</p>
            </div>
            <span class="px-2.5 py-1 rounded-lg text-xs font-mono font-black shrink-0 md:self-end ${
                isMyVote ? 'bg-emerald-600 text-white' : 'theme-panel border theme-accent-text'
            }">${isMyVote ? '✓ ' : ''}${count}</span>
        `;
        if (!myVote) btn.onclick = () => castCategoryVote(catId);
        list.appendChild(btn);
    });

    lockBtn.classList.toggle('hidden', !(isHost || hostOffline) || totalVotesCast === 0);
}

window.castCategoryVote = function(catId) {
    if (isActionBusy) return;
    playSfxSelect();
    isActionBusy = true;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'category_vote' || roomData.categoryTieCandidates) return;
        if (roomData.categoryVotes?.[myName]) return;
        if (!(roomData.categoryChoices || []).includes(catId)) return;

        if (!roomData.categoryVotes) roomData.categoryVotes = {};
        roomData.categoryVotes[myName] = catId;

        const onlinePlayers = getOnlinePlayers(roomData);
        if (onlinePlayers.every(p => roomData.categoryVotes[p])) {
            resolveCategoryVotesInData(roomData);
        }
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

window.hostForceLockCategoryVotes = function() {
    if (isActionBusy) return;
    isActionBusy = true;
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'category_vote' || roomData.categoryTieCandidates) return;
        resolveCategoryVotesInData(roomData);
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

window.breakCategoryTie = function(catId) {
    if (isActionBusy) return;
    playSfxSelect();
    isActionBusy = true;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'category_vote' || !roomData.categoryTieCandidates) return;
        const firstJudge = roomData.judgeOrder?.[0] || roomData.judge;
        const firstJudgeOffline = !isPlayerOnline(roomData, firstJudge);
        if (myName !== firstJudge && !firstJudgeOffline) return;
        if (!roomData.categoryTieCandidates.includes(catId)) return;
        launchFirstTurnWithCategory(roomData, catId);
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

// ==========================================
// GAMEPLAY, CARD FAN & VOTING ACTIONS
// ==========================================
window.startGame = function() {
    if (!isHost) return;
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData) return;
        const players = roomData.players || {};
        const onlineNames = Object.keys(players)
            .filter(p => players[p]?.online !== false)
            .sort((a, b) => (players[a].joinedAt || 0) - (players[b].joinedAt || 0));
        if (onlineNames.length < 2) return;

        const allNames = Object.keys(players).sort((a, b) => (players[a].joinedAt || 0) - (players[b].joinedAt || 0));
        const settings = roomData.settings || { levelLimit: 'B2', useAllBlackCards: false, rounds: 3, handSize: 5, timerEnabled: false, timerSeconds: 60 };
        const handSize = settings.handSize || 5;
        
        let deck = shuffleArray(getWhitePoolForLevel(settings.levelLimit || 'B2').map(c => c.base));
        const hands = {};
        allNames.forEach(p => {
            hands[p] = deck.slice(0, handSize);
            deck = deck.slice(handSize);
        });

        roomData.gameId = Date.now();
        roomData.judgeOrder = allNames;
        roomData.currentRound = 1;
        roomData.turnIndex = allNames.indexOf(onlineNames[0]);
        roomData.judge = onlineNames[0];
        roomData.hands = hands;
        roomData.deck = deck;
        roomData.submissions = null;
        roomData.exchanged = null;
        roomData.judgePick = null;
        roomData.crowdVotes = null;
        roomData.roundResult = null;
        roomData.categoryVotes = null;
        roomData.categoryTieCandidates = null;

        if (settings.useAllBlackCards) {
            roomData.categoryChoices = null;
            launchFirstTurnWithCategory(roomData, 'ALL');
        } else {
            roomData.categoryChoices = shuffleArray(Object.keys(blackCardDecks)).slice(0, 3);
            roomData.selectedCategory = null;
            roomData.phase = 'category_vote';
        }
        return roomData;
    }).then((res) => {
        if (!res.committed && getOnlinePlayers(latestRoomData || {}).length < 2) {
            alert("Wait for at least 2 online players before starting!");
        }
    });
};

function showActiveHandUI(alreadyExchanged) {
    document.getElementById('submittedState').classList.add('hidden');
    document.getElementById('suffixActionPanel').classList.remove('hidden');
    document.getElementById('handFanStage').classList.remove('hidden');

    if(selectedBaseCard) {
        document.getElementById('noCardSelectedPrompt').classList.add('hidden');
        document.getElementById('cardSelectedControls').classList.remove('hidden');
        document.getElementById('selectedWordLabel').innerText = selectedBaseCard;

        const swapBtn = document.getElementById('swapBtn');
        if (alreadyExchanged) {
            swapBtn.disabled = true;
            swapBtn.innerText = "Swap Used";
            swapBtn.className = "text-[11px] font-bold px-2.5 py-1 rounded-lg opacity-40 theme-inset border cursor-not-allowed shrink-0";
        } else {
            swapBtn.disabled = false;
            swapBtn.innerText = "↻ Swap Card";
            swapBtn.className = "text-[11px] font-extrabold px-2.5 py-1 rounded-lg theme-inset theme-accent-text border transition card-press shrink-0";
        }
    } else {
        document.getElementById('cardSelectedControls').classList.add('hidden');
        document.getElementById('noCardSelectedPrompt').classList.remove('hidden');
    }
}

function showSubmittedUI(word, timedOut) {
    document.getElementById('suffixActionPanel').classList.add('hidden');
    document.getElementById('handFanStage').classList.add('hidden');
    document.getElementById('submittedState').classList.remove('hidden');

    const titleEl = document.getElementById('submittedTitle');
    const subEl = document.getElementById('submittedSubtitle');
    if (timedOut) {
        titleEl.className = "text-amber-500 font-extrabold text-sm";
        titleEl.innerHTML = "Time's up!";
        subEl.innerText = "Moving to voting & judging...";
    } else {
        titleEl.className = "text-emerald-500 font-extrabold text-sm";
        titleEl.innerHTML = `Played: "<span class="theme-text">${escHtml(word)}</span>"`;
        subEl.innerText = "Waiting for the remaining online players to submit...";
    }
}

function renderHandFan() {
    const container = document.getElementById('handFanContainer');
    container.innerHTML = '';

    const N = currentHand.length;
    container.className = N <= 3
        ? "relative w-full h-[11.5rem] md:h-[13rem]"
        : N <= 5
            ? "relative w-full h-[15.5rem] md:h-[18.5rem]"
            : "relative w-full h-[19.5rem] md:h-[23.5rem]";

    const maxSpread = N <= 1 ? 0 : N === 2 ? 12 : Math.min(33, N * 5.1);
    const selectedIdx = selectedBaseCard ? currentHand.indexOf(selectedBaseCard) : -1;

    currentHand.forEach((baseWord, idx) => {
        const isSelected = (idx === selectedIdx);
        const baseAngle = N <= 1 ? 0 : -maxSpread + (idx * (2 * maxSpread) / (N - 1));

        let offset = 0;
        if (selectedIdx !== -1 && idx !== selectedIdx) {
            const dist = Math.abs(idx - selectedIdx);
            const push = Math.max(4, 10 - (dist - 1) * 2.5);
            offset = idx < selectedIdx ? -push : push;
        }
        const finalAngle = Math.max(-37, Math.min(37, baseAngle + offset));
        const isNewlyDrawn = pendingDrawIndices.has(idx);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fan-card-slot text-left focus:outline-none';
        btn.style.zIndex = isSelected ? 40 : (idx + 1);
        btn.style.transform = isSelected
            ? `rotate(${finalAngle.toFixed(1)}deg) translateX(1.5rem) scale(1.06)`
            : `rotate(${finalAngle.toFixed(1)}deg)`;

        const face = document.createElement('div');
        face.className = `w-full h-full rounded-xl shadow-lg border-2 flex items-center justify-between pl-6 pr-3.5 transition-colors ${
            isSelected
                ? 'bg-indigo-50 text-indigo-950 border-indigo-500 ring-4 ring-indigo-500/40'
                : 'bg-white text-slate-900 border-slate-300'
        } ${isNewlyDrawn ? 'animate-card-draw' : ''}`;

        if (isNewlyDrawn) {
            face.style.animationDelay = pendingDrawIndices.size > 1 ? `${idx * 75}ms` : '0ms';
        }

        face.innerHTML = `
            <span class="w-1.5 h-1.5 rounded-full bg-slate-300 shrink-0"></span>
            <span class="text-sm font-black tracking-tight whitespace-nowrap text-right">${escHtml(baseWord)}</span>
        `;

        btn.appendChild(face);
        btn.onclick = () => selectBaseCard(baseWord);
        container.appendChild(btn);
    });

    pendingDrawIndices.clear();
}

window.selectBaseCard = function(baseWord) {
    playSfxSelect();
    selectedBaseCard = (selectedBaseCard === baseWord) ? null : baseWord;
    const alreadyExchanged = !!(latestRoomData?.exchanged && latestRoomData.exchanged[myName]);
    showActiveHandUI(alreadyExchanged);
    renderHandFan();
};

window.exchangeSelectedCard = function() {
    if (!selectedBaseCard || isActionBusy) return;
    isActionBusy = true;
    const targetCard = selectedBaseCard;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'playing') return;
        if (roomData.exchanged?.[myName] || roomData.submissions?.[myName]) return;
        const hand = roomData.hands?.[myName];
        if (!Array.isArray(hand)) return;
        const idx = hand.indexOf(targetCard);
        if (idx === -1) return;

        const { drawn, remainingDeck } = drawUniqueCardsFromRoom(roomData, 1, [targetCard]);
        if (drawn.length === 0) return;

        hand[idx] = drawn[0];
        remainingDeck.push(targetCard);
        roomData.hands[myName] = hand;
        roomData.deck = remainingDeck;
        if (!roomData.exchanged) roomData.exchanged = {};
        roomData.exchanged[myName] = true;
        return roomData;
    }).then(() => { selectedBaseCard = null; })
      .finally(() => { isActionBusy = false; });
};

window.submitWithEnding = function(ending) {
    if (!selectedBaseCard || isActionBusy) return;
    const cardObj = findWhiteCardObj(selectedBaseCard);
    if (!cardObj) return;

    playSfxSelect();
    isActionBusy = true;
    const baseToPlay = selectedBaseCard;
    const finalWord = ending === 'ed' ? cardObj.ed : cardObj.ing;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'playing') return;
        if (roomData.submissions?.[myName]) return;

        if (!roomData.submissions) roomData.submissions = {};
        roomData.submissions[myName] = { word: finalWord, base: baseToPlay, ending: ending };

        const onlineNonJudges = Object.keys(roomData.players || {})
            .filter(p => p !== roomData.judge && roomData.players[p]?.online !== false);
        if (onlineNonJudges.every(p => roomData.submissions[p])) {
            roomData.phase = 'judging';
        }
        return roomData;
    }).then((res) => {
        if (res.committed) {
            selectedBaseCard = null;
            showSubmittedUI(finalWord, false);
        }
    }).finally(() => { isActionBusy = false; });
};

function renderCrowdVoteView(data, judgeOffline) {
    const submissions = data.submissions || {};
    const subKeys = Object.keys(submissions);
    const expectedEnding = data.blackCard?.expected || 'ing';
    const myVote = data.crowdVotes?.[myName] || null;
    const eligibleVoters = getEligibleCrowdVoters(data);
    const canIVote = eligibleVoters.includes(myName);

    const promptEl = document.getElementById('crowdVotePrompt');
    const listEl = document.getElementById('crowdVoteList');
    const rescueBtn = document.getElementById('rescueAbsentJudgeVoteBtn');
    listEl.innerHTML = '';

    rescueBtn.classList.toggle('hidden', !(judgeOffline || isHost));

    if (subKeys.length === 0) {
        promptEl.innerText = "Nobody submitted a card this turn.";
        return;
    }

    promptEl.innerText = myVote
        ? (judgeOffline ? "Vote cast! Judge disconnected — anyone can continue below." : "Vote locked in! Waiting for Judge & remaining voters...")
        : !canIVote
            ? (judgeOffline ? "Judge disconnected — anyone can finalise below." : "No other valid answers to vote for. Waiting for Judge...")
            : "Vote for your favourite valid answer from someone else:";

    const sortedSubKeys = [...subKeys].sort((a, b) => submissions[a].word.localeCompare(submissions[b].word));

    sortedSubKeys.forEach(player => {
        const sub = submissions[player];
        const isCorrect = (sub.ending === expectedEnding);
        const isMine = (player === myName);
        const isMyVote = (myVote === player);

        const row = document.createElement('div');
        row.className = isCorrect
            ? `bg-white text-slate-900 p-3 rounded-xl shadow-md border-2 ${isMyVote ? 'border-amber-500 ring-2 ring-amber-400/50' : 'border-slate-300'} flex flex-wrap justify-between items-center gap-2`
            : "bg-orange-100 text-orange-950 p-3 rounded-xl shadow-md border-2 border-orange-500 flex flex-wrap justify-between items-center gap-2";

        const leftBox = document.createElement('div');
        leftBox.className = "flex flex-col items-start min-w-0";

        const wordSpan = document.createElement('span');
        wordSpan.className = "font-black text-base";
        wordSpan.innerText = sub.word;
        leftBox.appendChild(wordSpan);

        if (!isCorrect) {
            const warn = document.createElement('span');
            warn.className = "mt-0.5 text-[10px] font-black uppercase bg-orange-500 text-white px-2 py-0.5 rounded-full";
            warn.innerText = `⚠ Wrong suffix`;
            leftBox.appendChild(warn);
        } else if (isMine) {
            const mineTag = document.createElement('span');
            mineTag.className = "mt-0.5 text-[10px] font-bold uppercase text-slate-500";
            mineTag.innerText = "Your card";
            leftBox.appendChild(mineTag);
        }

        row.appendChild(leftBox);

        if (isCorrect && !isMine) {
            if (myVote) {
                if (isMyVote) {
                    const badge = document.createElement('span');
                    badge.className = "bg-amber-400 text-slate-950 px-3 py-1 rounded-lg text-xs font-black uppercase shrink-0";
                    badge.innerText = "Voted ★";
                    row.appendChild(badge);
                }
            } else {
                const voteBtn = document.createElement('button');
                voteBtn.type = 'button';
                voteBtn.className = "theme-btn-primary px-3.5 py-1.5 rounded-lg text-xs font-black tracking-wide uppercase shadow-sm card-press shrink-0";
                voteBtn.innerText = "Vote ★";
                voteBtn.onclick = () => castCrowdVote(player);
                row.appendChild(voteBtn);
            }
        }

        listEl.appendChild(row);
    });
}

window.castCrowdVote = function(targetPlayer) {
    if (isActionBusy) return;
    playSfxSelect();
    isActionBusy = true;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'judging') return;
        if (myName === roomData.judge || targetPlayer === myName) return;
        if (roomData.crowdVotes?.[myName]) return;

        const expected = roomData.blackCard?.expected || 'ing';
        if (roomData.submissions?.[targetPlayer]?.ending !== expected) return;

        if (!roomData.crowdVotes) roomData.crowdVotes = {};
        roomData.crowdVotes[myName] = targetPlayer;

        const eligible = getEligibleCrowdVoters(roomData);
        if (roomData.judgePick && eligible.every(v => roomData.crowdVotes && roomData.crowdVotes[v])) {
            finaliseTurnResultsInData(roomData);
        }
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

function renderJudgeView(data) {
    const submissions = data.submissions || {};
    const container = document.getElementById('submissionsContainer');
    const promptEl = document.getElementById('judgePromptText');
    const forceBtn = document.getElementById('judgeForceBtn');
    const finishVotesBtn = document.getElementById('judgeFinishVotesBtn');
    const skipBtn = document.getElementById('judgeSkipBtn');

    container.innerHTML = '';
    const onlineNonJudges = Object.keys(data.players || {})
        .filter(p => p !== data.judge && data.players[p]?.online !== false);
    const subKeys = Object.keys(submissions);
    const expectedEnding = data.blackCard?.expected || 'ing';

    if (data.phase === 'playing') {
        skipBtn.classList.add('hidden');
        finishVotesBtn.classList.add('hidden');
        if (onlineNonJudges.length === 0) {
            promptEl.innerText = "No other online players right now.";
            container.innerHTML = `<div class="p-5 text-center theme-muted text-xs italic theme-inset rounded-2xl border border-dashed">Waiting for teammates to reconnect, or skip this turn.</div>`;
            skipBtn.innerText = "Skip Turn ➔";
            skipBtn.classList.remove('hidden');
            skipBtn.onclick = () => skipAbsentJudgeTurn();
            forceBtn.classList.add('hidden');
            return;
        }
        promptEl.innerText = `Waiting for online players (${subKeys.length}/${onlineNonJudges.length} submitted)...`;
        container.innerHTML = `<div class="p-5 text-center theme-muted text-xs italic theme-inset rounded-2xl border border-dashed">Submissions stay hidden until online players submit (or time runs out).</div>`;
        forceBtn.classList.toggle('hidden', subKeys.length === 0);
        return;
    }

    forceBtn.classList.add('hidden');

    if (subKeys.length === 0) {
        finishVotesBtn.classList.add('hidden');
        promptEl.innerText = "Time's up! Nobody submitted a card this turn.";
        skipBtn.innerText = `Pass Judge Role to ${getNextOnlineJudgeInfo(data).nextJudge} ➔`;
        skipBtn.classList.remove('hidden');
        skipBtn.onclick = () => nextTurn();
        return;
    }

    const eligibleVoters = getEligibleCrowdVoters(data);
    const votesCount = eligibleVoters.filter(v => data.crowdVotes && data.crowdVotes[v]).length;
    const judgePicked = data.judgePick;

    const sortedSubKeys = [...subKeys].sort((a, b) => submissions[a].word.localeCompare(submissions[b].word));
    let anyValid = false;

    sortedSubKeys.forEach(player => {
        const sub = submissions[player];
        const isCorrectEnding = (sub.ending === expectedEnding);
        if (isCorrectEnding) anyValid = true;
        const isMyPick = (judgePicked === player);

        const row = document.createElement('div');
        row.className = isCorrectEnding
            ? `bg-white text-slate-900 p-3.5 rounded-xl shadow-md border-2 ${isMyPick ? 'border-emerald-500 ring-2 ring-emerald-400/50' : 'border-slate-300'} flex flex-wrap justify-between items-center gap-2`
            : "bg-orange-100 text-orange-950 p-3.5 rounded-xl shadow-md border-2 border-orange-500 ring-2 ring-orange-500/40 flex flex-wrap justify-between items-center gap-2";

        const leftBox = document.createElement('div');
        leftBox.className = "flex flex-col items-start min-w-0";

        const wordSpan = document.createElement('span');
        wordSpan.className = "font-black text-base";
        wordSpan.innerText = sub.word;
        leftBox.appendChild(wordSpan);

        if (!isCorrectEnding) {
            const warnTag = document.createElement('span');
            warnTag.className = "mt-0.5 text-[10px] font-black uppercase tracking-wider bg-orange-500 text-white px-2 py-0.5 rounded-full";
            warnTag.innerText = `⚠ Wrong suffix (needs -${expectedEnding})`;
            leftBox.appendChild(warnTag);
        }

        row.appendChild(leftBox);

        if (judgePicked) {
            if (isMyPick) {
                const chosenTag = document.createElement('span');
                chosenTag.className = "bg-emerald-600 text-white px-3 py-1.5 rounded-lg text-xs font-black uppercase shrink-0";
                chosenTag.innerText = "Your Pick ✓";
                row.appendChild(chosenTag);
            }
        } else if (isCorrectEnding) {
            const pickBtn = document.createElement('button');
            pickBtn.type = 'button';
            pickBtn.className = "bg-emerald-600 active:bg-emerald-700 text-white px-4 py-2 rounded-lg text-xs font-black tracking-wide uppercase transition shadow-sm card-press shrink-0";
            pickBtn.innerText = "Pick";
            pickBtn.onclick = () => judgePickWinner(player);
            row.appendChild(pickBtn);
        } else {
            const invalidTag = document.createElement('span');
            invalidTag.className = "bg-orange-500/20 text-orange-900 border border-orange-500/40 px-2.5 py-1 rounded-lg text-[10px] font-black uppercase shrink-0";
            invalidTag.innerText = "Ineligible";
            row.appendChild(invalidTag);
        }

        container.appendChild(row);
    });

    if (judgePicked) {
        promptEl.innerText = `Your pick is locked! Waiting for Crowd Votes (${votesCount}/${eligibleVoters.length})...`;
        finishVotesBtn.classList.remove('hidden');
        skipBtn.classList.add('hidden');
    } else if (anyValid) {
        promptEl.innerText = `Pick your winner (+5 pts). Crowd votes: ${votesCount}/${eligibleVoters.length}`;
        finishVotesBtn.classList.add('hidden');
        skipBtn.classList.add('hidden');
    } else {
        promptEl.innerText = "None of the answers used the right suffix! Skip this turn:";
        finishVotesBtn.classList.add('hidden');
        skipBtn.innerText = "No Winner — Skip & Pass Judge Role ➔";
        skipBtn.classList.remove('hidden');
        skipBtn.onclick = () => skipTurnNoWinner();
    }
}

window.forceJudgePhase = function() {
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'playing') return;
        roomData.phase = 'judging';
        return roomData;
    });
};

window.skipAbsentJudgeTurn = function() {
    if (isActionBusy) return;
    isActionBusy = true;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'playing') return;
        const judgeOffline = !isPlayerOnline(roomData, roomData.judge);
        if (!judgeOffline && roomData.host !== myName) return;

        const settings = roomData.settings || { rounds: 3, timerEnabled: false, timerSeconds: 60 };
        const { nextTurnIdx, nextRound, nextJudge } = getNextOnlineJudgeInfo(roomData);

        if (nextRound > settings.rounds) {
            roomData.phase = 'game_over';
            roomData.submissions = null;
            return roomData;
        }

        const activeBlackPool = getBlackCardsForRoom(roomData);
        let usedBlack = roomData.usedBlackCards || [];
        let availableBlack = activeBlackPool.filter(c => !usedBlack.includes(c.text));
        if (availableBlack.length === 0) {
            usedBlack = [];
            availableBlack = activeBlackPool.filter(c => c.text !== roomData.blackCard?.text);
        }
        const nextBlack = availableBlack[Math.floor(Math.random() * availableBlack.length)] || activeBlackPool[0];
        usedBlack.push(nextBlack.text);

        roomData.phase = 'playing';
        roomData.turnIndex = nextTurnIdx;
        roomData.currentRound = nextRound;
        roomData.judge = nextJudge;
        roomData.blackCard = nextBlack;
        roomData.usedBlackCards = usedBlack;
        roomData.submissions = null;
        roomData.exchanged = null;
        roomData.judgePick = null;
        roomData.crowdVotes = null;
        roomData.roundResult = null;
        roomData.turnId = Date.now();
        roomData.turnDeadline = settings.timerEnabled ? (serverNow() + settings.timerSeconds * 1000) : null;
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

window.resolveWithoutJudge = function() {
    if (isActionBusy) return;
    isActionBusy = true;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'judging') return;
        const judgeOffline = !isPlayerOnline(roomData, roomData.judge);
        if (!judgeOffline && roomData.host !== myName) return;

        finaliseTurnResultsInData(roomData);
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

window.judgePickWinner = function(winnerName) {
    if (isActionBusy) return;
    playSfxSelect();
    isActionBusy = true;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'judging' || roomData.judgePick) return;
        if (!roomData.players?.[winnerName] || !roomData.submissions?.[winnerName]) return;

        const expected = roomData.blackCard?.expected || 'ing';
        if (roomData.submissions[winnerName].ending !== expected) return;

        roomData.judgePick = winnerName;
        const eligible = getEligibleCrowdVoters(roomData);
        if (eligible.every(v => roomData.crowdVotes && roomData.crowdVotes[v])) {
            finaliseTurnResultsInData(roomData);
        }
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

window.finaliseJudgingNow = function() {
    if (isActionBusy) return;
    isActionBusy = true;
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'judging' || !roomData.judgePick) return;
        finaliseTurnResultsInData(roomData);
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

window.skipTurnNoWinner = function() {
    if (isActionBusy) return;
    isActionBusy = true;
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData || roomData.phase !== 'judging') return;
        roomData.roundResult = { judgeWinner: null, crowdWinners: [], crowdPoints: 0, crowdIsTie: false, skipped: true };
        roomData.phase = 'round_end';
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

window.nextTurn = function() {
    if (isActionBusy) return;
    isActionBusy = true;

    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData) return;
        if (roomData.phase !== 'round_end' && roomData.phase !== 'judging') return;

        const settings = roomData.settings || { levelLimit: 'B2', rounds: 3, handSize: 5, timerEnabled: false, timerSeconds: 60 };
        const handSize = settings.handSize || 5;
        const players = roomData.players || {};
        const submissions = roomData.submissions || {};
        const hands = roomData.hands || {};

        Object.keys(players).forEach(p => {
            if (!Array.isArray(hands[p])) hands[p] = [];
            const sub = submissions[p];
            if (sub && sub.base) {
                const idx = hands[p].indexOf(sub.base);
                if (idx > -1) {
                    const { drawn, remainingDeck } = drawUniqueCardsFromRoom({ settings, hands, deck: roomData.deck || [] }, 1, [sub.base]);
                    if (drawn.length > 0) {
                        hands[p][idx] = drawn[0];
                        remainingDeck.push(sub.base);
                        roomData.deck = remainingDeck;
                    } else {
                        hands[p].splice(idx, 1);
                    }
                }
            }
            const needed = handSize - hands[p].length;
            if (needed > 0) {
                const { drawn, remainingDeck } = drawUniqueCardsFromRoom({ settings, hands, deck: roomData.deck || [] }, needed);
                hands[p] = hands[p].concat(drawn);
                roomData.deck = remainingDeck;
            }
        });
        roomData.hands = hands;

        const { nextTurnIdx, nextRound, nextJudge } = getNextOnlineJudgeInfo(roomData);

        if (nextRound > settings.rounds) {
            roomData.phase = 'game_over';
            roomData.submissions = null;
            roomData.exchanged = null;
            roomData.judgePick = null;
            roomData.crowdVotes = null;
            roomData.roundResult = null;
            return roomData;
        }

        const activeBlackPool = getBlackCardsForRoom(roomData);
        let usedBlack = roomData.usedBlackCards || [];
        let availableBlack = activeBlackPool.filter(c => !usedBlack.includes(c.text));
        if (availableBlack.length === 0) {
            usedBlack = [];
            availableBlack = activeBlackPool.filter(c => c.text !== roomData.blackCard?.text);
        }
        const nextBlack = availableBlack[Math.floor(Math.random() * availableBlack.length)] || activeBlackPool[0];
        usedBlack.push(nextBlack.text);

        roomData.phase = 'playing';
        roomData.turnIndex = nextTurnIdx;
        roomData.currentRound = nextRound;
        roomData.judge = nextJudge;
        roomData.blackCard = nextBlack;
        roomData.usedBlackCards = usedBlack;
        roomData.submissions = null;
        roomData.exchanged = null;
        roomData.judgePick = null;
        roomData.crowdVotes = null;
        roomData.roundResult = null;
        roomData.turnId = Date.now();
        roomData.turnDeadline = settings.timerEnabled ? (serverNow() + settings.timerSeconds * 1000) : null;
        return roomData;
    }).finally(() => { isActionBusy = false; });
};

function renderLeaderboard(players) {
    const list = document.getElementById('finalLeaderboard');
    const sorted = Object.keys(players).sort((a, b) => (players[b].score || 0) - (players[a].score || 0));
    const uniquePositiveScores = [...new Set(sorted.map(p => players[p].score || 0).filter(s => s > 0))];
    const medals = ['🥇', '🥈', '🥉'];

    list.innerHTML = sorted.map((p, idx) => {
        const score = players[p].score || 0;
        const tier = score > 0 ? uniquePositiveScores.indexOf(score) : -1;
        const isFirstPlace = tier === 0;
        const badge = (tier >= 0 && tier < 3) ? medals[tier] : `${idx + 1}.`;

        return `
            <li class="p-3 rounded-xl flex justify-between items-center gap-2 border ${isFirstPlace ? 'bg-amber-500/20 border-amber-500' : 'theme-inset'}">
                <span class="font-bold text-sm theme-text flex items-center gap-2 min-w-0">
                    <span>${badge}</span>
                    <span class="truncate">${escHtml(p)}</span>
                </span>
                <span class="font-mono font-black text-emerald-500 text-sm shrink-0">${score} pts</span>
            </li>
        `;
    }).join('');
}

window.playAgain = function() {
    runTransaction(ref(db, 'rooms/' + roomCode), (roomData) => {
        if (!roomData) return;
        const hostOffline = !isPlayerOnline(roomData, roomData.host);
        if (roomData.host !== myName && !hostOffline) return;

        if (hostOffline) roomData.host = myName;

        Object.keys(roomData.players || {}).forEach(p => {
            roomData.players[p].score = 0;
        });
        roomData.phase = 'lobby';
        roomData.hands = null;
        roomData.deck = null;
        roomData.submissions = null;
        roomData.exchanged = null;
        roomData.judgePick = null;
        roomData.crowdVotes = null;
        roomData.roundResult = null;
        roomData.usedBlackCards = null;
        roomData.categoryChoices = null;
        roomData.categoryVotes = null;
        roomData.categoryTieCandidates = null;
        roomData.selectedCategory = null;
        return roomData;
    });
};