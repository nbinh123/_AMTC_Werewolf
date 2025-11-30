const express = require('express');
const app = express();
const http = require('http').createServer(app);
const path = require('path');

const io = require('socket.io')(http, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

app.use(express.static('public'));

// Game state
let gameState = {
    players: [],
    hostId: null,
    gameMode: 'manual', // manual hoặc auto
    gameStarted: false,
    currentPhase: 'waiting',
    dayCount: 0,
    roles: {},
    secondaryRoles: new Set(), // THÊM: Lưu danh sách vai phụ đã được thêm
    nightActions: [],
    nightLog: [],
    readyPlayers: new Set()
};

const ROLES_DATA = [];

function getRolesData() {
    const data = require("./data/roles.json");
    return data.roles;
}

///////////////////////////////////////////////// 1 lan
ROLES_DATA.push(...getRolesData());

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public/index.html"));
});

app.get("/admin", (req, res) => {
    res.sendFile(path.join(__dirname, "public/administrator.html"));
});

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);
    // Admin join
    socket.on('join-admin', () => {
        socket.join('admin-room');
        console.log('Admin joined:', socket.id);

        // Gửi thông tin hiện tại
        socket.emit('admin-info', {
            players: gameState.players.map(p => ({
                id: p.id,
                name: p.name,
                role: p.role,
                alive: p.alive
            }))
        });

        socket.emit('night-actions', gameState.nightLog);
    });

    // Admin kết thúc game
    socket.on('admin-end-game', () => {
        if (!gameState.gameStarted) {
            socket.emit('error', 'Không có game nào đang chạy!');
            return;
        }

        forceEndGame();
    });

    // Thêm event handler mới
    socket.on('add-secondary-role', (roleName) => {
        if (gameState.gameStarted) return;

        // Khởi tạo nếu chưa có
        if (!gameState.secondaryRoles) {
            gameState.secondaryRoles = new Set();
        }

        // Thêm vai vào danh sách vai phụ
        gameState.secondaryRoles.add(roleName);

        // Khởi tạo count = 0 nếu chưa có
        if (!gameState.roles[roleName]) {
            gameState.roles[roleName] = 0;
        }

        // Broadcast cho tất cả người chơi khác
        socket.broadcast.emit('secondary-role-added', roleName);
    });

    socket.on('remove-secondary-role', (roleName) => {
        if (gameState.gameStarted) return;

        // Khởi tạo nếu chưa có
        if (!gameState.secondaryRoles) {
            gameState.secondaryRoles = new Set();
        }

        // Xóa vai khỏi danh sách vai phụ
        gameState.secondaryRoles.delete(roleName);

        // Set count = 0
        if (gameState.roles[roleName]) {
            gameState.roles[roleName] = 0;
            io.emit('roles-updated', gameState.roles);
        }

        // Broadcast cho tất cả người chơi khác
        socket.broadcast.emit('secondary-role-removed', roleName);
    });

    // Người chơi tham gia
    socket.on('join-game', (playerName) => {
        if (gameState.gameStarted) {
            socket.emit('error', 'Trò chơi đã bắt đầu!');
            return;
        }

        const player = {
            id: socket.id,
            name: playerName,
            role: null,
            alive: true,
            ready: false,
            isHost: false
        };

        // Người đầu tiên là quản trò
        if (gameState.players.length === 0) {
            gameState.hostId = socket.id;
            player.isHost = true;

            // RESET ROLES khi tạo phòng mới
            gameState.roles = {};
            ROLES_DATA.forEach(role => {
                gameState.roles[role.name] = 0;
            });
        }


        gameState.players.push(player);

        socket.emit('joined-lobby', {
            isHost: player.isHost,
            gameMode: gameState.gameMode
        });

        // Gửi danh sách người chơi
        broadcastLobbyPlayers();

        // Gửi thông tin game mode cho người vừa join
        socket.emit('game-mode-changed', gameState.gameMode);

        // Khởi tạo roles nếu chưa có
        if (Object.keys(gameState.roles).length === 0) {
            ROLES_DATA.forEach(role => {
                gameState.roles[role.name] = 0;
            });
        }
        socket.emit('init-roles', gameState.roles);

        // THÊM: Gửi danh sách vai phụ đã được thêm
        gameState.secondaryRoles.forEach(roleName => {
            socket.emit('secondary-role-added', roleName);
        });

        // THÊM kiểm tra an toàn
        if (gameState.secondaryRoles && gameState.secondaryRoles.size > 0) {
            gameState.secondaryRoles.forEach(roleName => {
                socket.emit('secondary-role-added', roleName);
            });
        }
    });


    // Thay đổi chế độ game
    socket.on('change-game-mode', (mode) => {
        if (socket.id !== gameState.hostId) return;

        gameState.gameMode = mode;
        gameState.readyPlayers.clear();
        gameState.players.forEach(p => p.ready = false);

        io.emit('game-mode-changed', mode);
        broadcastLobbyPlayers();

        // Chỉ broadcast ready status nếu ở chế độ auto
        if (mode === 'auto') {
            broadcastReadyStatus();
        }
    });

    // Toggle sẵn sàng
    socket.on('toggle-ready', () => {
        // Chỉ cho phép toggle ready trong chế độ auto
        if (gameState.gameMode !== 'auto') return;

        const player = gameState.players.find(p => p.id === socket.id);
        if (!player) return;

        player.ready = !player.ready;

        if (player.ready) {
            gameState.readyPlayers.add(socket.id);
        } else {
            gameState.readyPlayers.delete(socket.id);
        }

        broadcastLobbyPlayers();
        broadcastReadyStatus();

        // Kiểm tra nếu tất cả đã sẵn sàng
        if (gameState.readyPlayers.size === gameState.players.length &&
            gameState.players.length >= 4) {
            startCountdown();
        }
    });

    // Chuyển quyền quản trò
    socket.on('transfer-host', (targetId) => {
        if (socket.id !== gameState.hostId) return;

        const targetPlayer = gameState.players.find(p => p.id === targetId);
        if (!targetPlayer) return;

        const fromPlayer = gameState.players.find(p => p.id === socket.id);

        io.to(targetId).emit('host-transfer-request', {
            fromId: socket.id,
            fromName: fromPlayer.name
        });
    });

    socket.on('accept-host-transfer', (fromId) => {
        if (fromId !== gameState.hostId) return;

        const oldHost = gameState.players.find(p => p.id === gameState.hostId);
        const newHost = gameState.players.find(p => p.id === socket.id);

        if (oldHost) oldHost.isHost = false;
        if (newHost) newHost.isHost = true;

        gameState.hostId = socket.id;

        io.emit('host-changed', {
            oldHostId: fromId,
            newHostId: socket.id,
            newHostName: newHost.name
        });

        // Thông báo cho người cũ
        io.to(fromId).emit('error', `${newHost.name} đã chấp nhận làm quản trò!`);

        broadcastLobbyPlayers();
    });

    socket.on('reject-host-transfer', (fromId) => {
        io.to(fromId).emit('error', 'Người chơi đã từ chối nhận quyền quản trò');
    });

    // Thay đổi số lượng vai
    socket.on('change-role-count', (data) => {
        const { roleName, delta } = data;
        const roleInfo = ROLES_DATA.find(r => r.name === roleName);

        if (!roleInfo) return;

        const newCount = (gameState.roles[roleName] || 0) + delta;

        if (newCount >= 0 && newCount <= roleInfo.max) {
            gameState.roles[roleName] = newCount;
            io.emit('roles-updated', gameState.roles);
        }
    });

    // Bắt đầu game
    socket.on('start-game', () => {
        // Chỉ host mới được bắt đầu trong chế độ manual
        if (gameState.gameMode === 'manual' && socket.id !== gameState.hostId) {
            socket.emit('error', 'Chỉ quản trò mới có thể bắt đầu!');
            return;
        }
        const actualPlayers = gameState.gameMode === 'manual'
            ? gameState.players.filter(p => p.id !== gameState.hostId)
            : gameState.players;
        if (actualPlayers.length < 4) {
            socket.emit('error', 'Cần ít nhất 4 người chơi!');
            return;
        }

        const totalRoles = Object.values(gameState.roles).reduce((sum, count) => sum + count, 0);
        if (totalRoles !== actualPlayers.length) {
            socket.emit('error', 'Số lượng vai phải bằng số người chơi!');
            return;
        }

        startGameLogic();
    });

    socket.on('disconnect', () => {
        const playerIndex = gameState.players.findIndex(p => p.id === socket.id);
        if (playerIndex === -1) return;

        const player = gameState.players[playerIndex];
        console.log(`${player.name} disconnected`);

        gameState.players.splice(playerIndex, 1);
        gameState.readyPlayers.delete(socket.id);

        // Nếu host rời đi, chuyển cho người khác
        if (socket.id === gameState.hostId && gameState.players.length > 0) {
            gameState.hostId = gameState.players[0].id;
            gameState.players[0].isHost = true;

            io.emit('host-changed', {
                oldHostId: socket.id,
                newHostId: gameState.hostId
            });
        }

        broadcastLobbyPlayers();
        broadcastReadyStatus();

        if (gameState.gameStarted) {
            updateHostInfo();
        }
    });
});


function broadcastLobbyPlayers() {
    const playerData = gameState.players.map(p => ({
        id: p.id,
        name: p.name,
        isHost: p.isHost,
        ready: p.ready
    }));

    io.emit('lobby-players', playerData);

    // Gửi cho admin room
    io.to('admin-room').emit('admin-lobby-update', playerData);

    // THÊM: Broadcast ready status nếu ở chế độ auto
    if (gameState.gameMode === 'auto') {
        broadcastReadyStatus();
    }
}
function broadcastReadyStatus() {
    // Trong chế độ auto, đếm tất cả mọi người (kể cả host)
    // Trong chế độ manual, không sử dụng ready (nên không cần broadcast)
    if (gameState.gameMode === 'manual') {
        return; // Không broadcast ready status trong chế độ manual
    }

    const readyCount = gameState.readyPlayers.size;
    const totalPlayers = gameState.players.length;

    io.emit('ready-status', {
        readyCount: readyCount,
        totalPlayers: totalPlayers
    });
}

function startCountdown() {
    let countdown = 3;

    const interval = setInterval(() => {
        io.emit('countdown', countdown);
        countdown--;

        if (countdown < 0) {
            clearInterval(interval);
            startGameLogic();
        }
    }, 1000);
}

function startGameLogic() {
    gameState.gameStarted = true;

    // Lọc người chơi (không bao gồm host)
    // Nếu chế độ manual, host không chơi. Nếu auto, host chơi bình thường
    const actualPlayers = gameState.gameMode === 'manual'
        ? gameState.players.filter(p => p.id !== gameState.hostId)
        : gameState.players;

    // Tạo mảng vai trò để phân
    const roleArray = [];
    Object.entries(gameState.roles).forEach(([roleName, count]) => {
        for (let i = 0; i < count; i++) {
            roleArray.push(roleName);
        }
    });

    // Xáo trộn và phân vai
    roleArray.sort(() => Math.random() - 0.5);
    actualPlayers.forEach((player, index) => {
        player.role = roleArray[index];

        io.to(player.id).emit('role-assigned', {
            role: player.role
        });
    });
    // Gửi thông báo cho host là observer
    // Chỉ gửi Observer nếu ở chế độ manual
    if (gameState.gameMode === 'manual') {
        io.to(gameState.hostId).emit('role-assigned', {
            role: 'Observer'
        });
    }


    io.emit('game-started');
    updateHostInfo();

    setTimeout(() => startNightPhase(), 2000);
}

function startNightPhase() {
    gameState.currentPhase = 'night';
    gameState.dayCount++;
    gameState.nightActions = [];
    gameState.nightLog = [];

    addNightLog(`--- ĐÊM ${gameState.dayCount} ---`);

    io.emit('phase-change', {
        phase: 'night',
        day: gameState.dayCount
    });

    updateHostInfo();

    // Gửi yêu cầu hành động cho các vai trò
    setTimeout(() => {
        gameState.players.forEach(player => {
            if (!player.alive) return;

            const alivePlayers = gameState.players
                .filter(p => p.alive && p.id !== player.id)
                .map(p => ({ id: p.id, name: p.name }));

            if (player.role === 'Werewolf' || player.role === 'Seer' ||
                player.role === 'Bodyguard' || player.role === 'Witch') {
                io.to(player.id).emit('request-action', {
                    role: player.role,
                    players: alivePlayers
                });
            }
        });
    }, 2000);
}

function addNightLog(message) {
    gameState.nightLog.push({
        time: new Date().toLocaleTimeString('vi-VN'),
        message
    });
    updateNightLog();
}

function updateNightLog() {
    // Gửi cho host nếu ở chế độ manual
    if (gameState.gameMode === 'manual') {
        io.to(gameState.hostId).emit('night-actions', gameState.nightLog);
    }

    // Luôn gửi cho admin room
    io.to('admin-room').emit('night-actions', gameState.nightLog);
}

function updateHostInfo() {
    const hostInfo = {
        players: gameState.players.map(p => ({
            id: p.id,
            name: p.name,
            role: p.role,
            alive: p.alive
        }))
    };

    // Gửi cho host nếu ở chế độ manual
    if (gameState.gameMode === 'manual') {
        io.to(gameState.hostId).emit('host-info', hostInfo);
    }

    // Luôn gửi cho admin room
    io.to('admin-room').emit('admin-info', hostInfo);
}

function startDayPhase() {
    gameState.currentPhase = 'day';

    io.emit('phase-change', {
        phase: 'day',
        day: gameState.dayCount
    });

    updateHostInfo();

    setTimeout(() => startVotingPhase(), 30000);
}

function startVotingPhase() {
    gameState.currentPhase = 'voting';

    io.emit('phase-change', {
        phase: 'voting'
    });

    const alivePlayers = gameState.players.filter(p => p.alive);
    alivePlayers.forEach(player => {
        io.to(player.id).emit('request-vote', {
            players: alivePlayers.filter(p => p.id !== player.id).map(p => ({
                id: p.id,
                name: p.name
            }))
        });
    });
}

function forceEndGame() {
    gameState.currentPhase = 'ended';
    gameState.gameStarted = false;

    addNightLog('=== GAME BỊ KẾT THÚC BỞI QUẢN TRỊ VIÊN ===');

    io.emit('game-end', {
        winner: 'admin',
        message: 'Trò chơi đã được kết thúc bởi quản trị viên!'
    });

    io.to('admin-room').emit('game-force-ended', 'Trò chơi đã được kết thúc!');

    updateNightLog();

    // Reset game state sau 5s
    setTimeout(() => {
        gameState = {
            players: [],
            hostId: null,
            gameMode: 'manual',
            gameStarted: false,
            currentPhase: 'waiting',
            dayCount: 0,
            roles: {},
            secondaryRoles: new Set(), // PHẢI CÓ
            nightActions: [],
            nightLog: [],
            readyPlayers: new Set()
        };
    }, 5000);
}
const PORT = process.env.PORT || 3000;
http.listen(PORT, "0.0.0.0", () => {
    console.log("Server chạy trên port", PORT);
});
