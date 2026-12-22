let saved=null;try{saved=localStorage.getItem('agentgram.language');}catch{}
const zh=saved==='zh',ko=saved==='ko'||!['en','zh'].includes(saved)&&/^ko\b/i.test(navigator.language||'');
if(ko){document.documentElement.lang='ko-KR';document.querySelector('#offline-title').textContent='인터넷에 연결되어 있지 않아요';document.querySelector('#offline-copy').textContent='대화는 서버에 저장돼 있어요. 다시 연결되면 이어서 쓸 수 있고, 새로 연결 설정을 할 필요는 없어요.';document.querySelector('#offline-retry').textContent='다시 연결';}
if(zh){document.documentElement.lang='zh-CN';document.querySelector('#offline-title').textContent='当前没有网络';document.querySelector('#offline-copy').textContent='对话已保存在你的实例中。恢复网络后即可继续，无需重新配对。';document.querySelector('#offline-retry').textContent='重新连接';}
let checking=false;async function reconnect(){if(checking)return;checking=true;try{const response=await fetch('/api/v1/status',{cache:'no-store',signal:AbortSignal.timeout?.(10000)});if(response.ok)location.replace('/'+location.hash);}catch{}finally{checking=false;}}
document.querySelector('#offline-retry').addEventListener('click',reconnect);window.addEventListener('online',reconnect);if(navigator.onLine!==false)void reconnect();
