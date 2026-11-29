// `node --test dist/test`의 진입점.
// Node 22+는 디렉터리 인자를 파일처럼 실행하므로(dist/test → dist/test/index.js), 여기서 모든 테스트 파일을 불러온다.
import './reducer.test.js';
import './butlers.parse.test.js';
import './arbiter.test.js';
import './monitor.test.js';
import './e2e-happy.test.js';
import './adapter-claude.test.js';
import './adapter-codex.test.js';
import './adapter-sz.test.js';
import './gate-reject-retry.test.js';
import './redteam-block-escalation.test.js';
import './monitor-steer-abort.test.js';
import './store.resume.test.js';
import './retro-profile.test.js';
