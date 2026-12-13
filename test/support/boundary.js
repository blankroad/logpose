// 시험의 실행 경계 구분 (test/*.test.js 글롭 밖이라 시험 파일로 돌지 않음).
//  - 실제 OS 경계 시험: NATIVE_BOUNDARY가 true인 환경(macOS sandbox-exec를 적용할 수 있음)에서만 돈다. 아니면 사유와 함께 건너뜀.
//  - 가짜 백엔드의 실행기·회귀 시험: 경계를 쓸 수 있으면 실제 경계 안에서, 쓸 수 없는 검증 환경(예: 이미 샌드박스 안이라
//    sandbox_apply가 거부됨)에서는 시험 전용 무경계 모드로 돈다. 운영(CLI·서버)은 언제나 경계 필수(fail-closed)다.
import { available } from '../../src/sandbox.js';

// LOGPOSE_TEST_NO_NATIVE_BOUNDARY=1: 경계를 쓸 수 없는 검증 환경을 이 기기에서 흉내 낸다 (시험 전용, 운영 코드는 읽지 않음)
const a = process.env.LOGPOSE_TEST_NO_NATIVE_BOUNDARY === '1' ? { ok: false, reason: 'LOGPOSE_TEST_NO_NATIVE_BOUNDARY=1 (흉내)' } : available();
export const NATIVE_BOUNDARY = a.ok;
export const BOUNDARY_SKIP = a.ok ? false : `실제 OS 실행 경계를 쓸 수 없는 환경 — ${a.reason}`;
/** Runner 생성 인수 sandbox: 가짜 백엔드 시험용 */
export const TEST_SANDBOX = a.ok ? {} : { testOnlyNoBoundary: true };

// 재시작 정리 시험은 실제 ps로 남은 그룹이 우리 것인지 확인한다. ps를 쓸 수 없는 환경(EPERM)에서는 사유와 함께 건너뛴다
// (그 환경에서 앱은 신호를 보내지 않고 막는다 — 이 동작 자체는 모의 시험 "확인할 수 없으면 신호를 보내지 않음"이 확인).
import { sys } from '../../src/proc.js';

export const PS_SKIP = sys.ps(process.pid) ? false : 'ps로 프로세스 시작 시각·명령을 읽을 수 없는 환경';
