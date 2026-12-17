// 测试夹具：模拟 runtime 子进程——握手后发一条 steer chunk，然后保活等父进程结束它
process.send?.({ type: 'runtime-ready' });
process.send?.({ type: 'steer', streamSessionId: 'ss-fwd-1', body: '现在起了哪些服务？', respond: true });
setInterval(() => {}, 60_000);
