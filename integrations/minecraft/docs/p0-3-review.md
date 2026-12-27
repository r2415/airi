# P0-3 검토 결과

[개선안](improvement-plan.md)의 P0-3는 P0 항목을 해소했다. 채팅에서 시작한 턴과 비동기 작업 결과·지연 피드백으로 이어진 턴 모두에서 권한 없는 `stop()`과 간접 중단을 막는다. P1(발신자 신원·채팅 재분할·`query` 시야)과 P2(치트 명령 문서화) 항목이 남아 있다.

## 확인한 변경

- `!pause`와 `!resume`은 `BOT_MASTER_USERNAME`을 확인한다. Mineflayer의 `#` 명령에도 발화자 검사가 있다. [채팅 처리](../src/cognitive/index.ts#L105) · [Mineflayer 명령 처리](../src/libs/mineflayer/core.ts#L418)
- `AiriBridge`는 `spark:command`의 `pause`와 `resume`을 제어 이벤트로 전달한다. 일반 채팅은 발화자 정보를 포함한 외부 데이터로 모델에 들어간다. [AiriBridge](../src/airi/airi-bridge.ts#L47) · [모델 입력](../src/cognitive/conscious/brain.ts#L2888)
- `botCall`은 허용 목록과 인자를 검사한다. 몸 제어 호출은 일시 정지, 위험 탈출, 실행 중인 제어 작업, 비신뢰 채팅 출처를 확인한다. 계획 프롬프트는 같은 허용 목록을 사용한다. [호출 목록](../src/libs/mineflayer/control-authority.ts#L83) · [실행 검사](../src/cognitive/conscious/js-planner.ts#L549) · [프롬프트 생성](../src/cognitive/conscious/prompts/brain-prompt.ts)

## 해결한 P0

### 비동기 작업 결과와 간접 경로의 중지 권한 전파

- 작업 큐 항목에 `untrustedChatOrigin`과 `originSender`를 저장하고, `completed`·`partial`·`failed`·`cancelled` 결과 피드백에 그대로 전파한다. 비신뢰 작업이 실패·취소·부분 완료돼도 신뢰 대기 작업은 유지된다. [작업 등록](../src/cognitive/conscious/brain.ts#L1400) · [출처 전파](../src/cognitive/conscious/brain.ts#L1994) · [큐 피드백 회귀 테스트](../src/cognitive/conscious/brain.test.ts#L2011)
- `chat({ feedback: true })`처럼 턴 종료 뒤 완료될 수 있는 즉시 액션은 공유 필드 대신 `WeakMap`에 발화자 출처를 묶는다. `checkBodyControlAuthority`·`forgetConversation`·`setNoActionBudget`도 트리거 이벤트 권한에 직접 바인딩한다. [액션 출처 추적](../src/cognitive/conscious/brain.ts#L364) · [지연 피드백 회귀 테스트](../src/cognitive/conscious/brain.test.ts#L1707)
- `masterUsername`이 설정됐거나 활성·대기 제어 작업이 있을 때는 비신뢰 채팅 턴의 오류를 `errorBurstGuard`와 `stopAfterDecisionFailures` 집계에서 제외해, 연쇄 오류로 신뢰 작업을 중단시키지 않는다. [오류 집계](../src/cognitive/conscious/brain.ts#L1051) · [가드 발동](../src/cognitive/conscious/brain.ts#L1104) · [오류 가드 회귀 테스트](../src/cognitive/conscious/brain.test.ts#L1758)
- 비신뢰 큐 작업은 `followControl: 'detach'`가 있어도 추종 대상(`clearFollowTarget`)을 해제하지 않는다. 신뢰 제어 채널(`masterUsername` 채팅, AIRI 명령, 신뢰 큐 피드백)의 `stop()`은 기존처럼 작동한다. [워커 추종 보호](../src/cognitive/conscious/brain.ts#L1545) · [중지 도구 실행](../src/cognitive/conscious/brain.ts#L2700) · [권한 회귀 테스트](../src/cognitive/conscious/brain.test.ts#L1608) · [추종 보호 회귀 테스트](../src/cognitive/conscious/brain.test.ts#L1782)

## 남은 문제

### P1

#### 채팅 명령 권한이 표시 이름에 의존한다

`!pause`, `!resume`, `#` 처리기는 Mineflayer의 `chat` 이벤트에서 받은 이름을 `masterUsername`과 비교한다. 표시 이름을 바꾸는 서버에서는 이 비교만으로 실제 발화자의 신원을 확인할 수 없다. [채팅 처리](../src/cognitive/index.ts#L105) · [Mineflayer 명령 처리](../src/libs/mineflayer/core.ts#L409)

합격 기준은 프로토콜이 전달한 발신자 정보로 명령 권한을 판단하는 것이다. 발화자를 확인할 수 없으면 일반 채팅으로만 처리한다.

#### 채팅 검사가 최종 전송 단위를 확인하지 않는다

채팅 래퍼는 기본 150자 단위로 분할하고 각 조각을 검사한다. 일부 구버전에서 Mineflayer 4.39.1의 `lib/plugins/chat.js`는 100자 단위로 다시 분할한다. [채팅 분할](../src/libs/mineflayer/chat-sender.ts#L119)

합격 기준은 최종 전송 단위마다 일반 채팅이 서버 명령으로 해석되지 않는 것이다.

#### `query`에 시야각과 가림 검사가 없다

`query`는 거리로 주변 블록과 엔티티를 수집한다. 시야각과 가림 검사가 없으므로 P0-3에서 참조하는 P1 관측 규칙은 아직 적용되지 않았다. [블록 관측](../src/cognitive/conscious/query-dsl.ts#L355) · [엔티티 관측](../src/cognitive/conscious/query-dsl.ts#L383)

### P2

#### 치트 명령 전송의 예외 조건이 개선안에 없다

`allowCheats`가 활성화되면 `sendCheatCommand()`가 별도 경로로 서버 명령을 전송한다. 개선안은 이 경로의 예외 조건과 권한을 정의하지 않는다. [치트 명령 전송](../src/libs/mineflayer/chat-sender.ts#L181)

치트 명령 전송을 지원할 경우 적용할 예외와 권한을 문서에 명시한다.

## 최종 P0 수정 검증 결과

| 검사 | 결과 |
| --- | --- |
| `pnpm -F @proj-airi/minecraft-bot typecheck` | 통과 |
| `pnpm -F @proj-airi/minecraft-bot exec vitest run --pool=threads --silent` | Minecraft 테스트 41개 파일, 431개 통과 |
| `pnpm exec eslint integrations/minecraft/src/cognitive/conscious/brain.ts integrations/minecraft/src/cognitive/conscious/brain.test.ts` | 오류 0건 (기존 `slop/no-chained-type-assertions` 경고 4건) |
| `git diff --check` | 통과 |

## 이전 P0 재검증 결과

| 검사 | 결과 |
| --- | --- |
| `vitest run --pool=threads --silent=true`의 `brain`, `control-authority`, `cognitive/index`, `airi-bridge` 테스트 | 4개 파일, 66개 통과 |
| `tsc --noEmit -p integrations/minecraft/tsconfig.json` | 통과 |
| `git diff --check` | 통과 |

## 최초 검증 결과

| 검사 | 결과 |
| --- | --- |
| `vitest run --pool=threads --silent` | Minecraft 테스트 41개 파일, 409개 통과 |
| `tsc --noEmit -p integrations/minecraft/tsconfig.json` | 통과 |
| `oxlint integrations/minecraft` | 오류 0건, `chat-sender.ts`의 `no-control-regex` 경고 1건 |
| `moeru-lint .` | ESLint 단계의 종료 결과 미확인 |
| `git diff --check` | 통과 |

남은 문제는 코드 검토 결과다. 실제 Minecraft 서버에서의 동작은 검증하지 않았다.
