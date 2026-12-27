# AIRI 마인크래프트 동료 봇 개선안

첫 목표는 원목 3개를 부탁받은 봇이 채집 중 물에 빠져도 살아 돌아와 실제로 주운 수량을 말하는 것이다.
이 장면으로 생존 반응, 작업 중단, 대화, 재계획을 함께 확인한다.

## 적용 범위와 순서

[기술 분석](../tech.md.md)의 네 단계 중 모의 검증을 첫 단계로 앞당긴다.
[모듈 README](../README.md)는 신뢰하는 서버에서의 로컬 개발과 Fabric 전환을 전제로 한다.
Mineflayer에서는 현재 동작을 고치고, Fabric으로 옮길 때도 같은 시나리오와 판정 기준을 사용한다.
**이식 대상(인지 계층 계약)** 과 **Mineflayer 임시 구현**의 경계를 구분해 과투자를 피한다.

- **Fabric 이식 대상**: 행동 결과 봉투 스키마, 권한 제어 정책, 반복 실패 판정, 검증 시나리오와 합격 기준.
- **Mineflayer 임시 구현**: `physicsTick` fast-path 연결, raycast 차폐 필터, 스킬별 패스파인더·인터럽트 보완.

| 순서 | 플레이어가 확인할 변화 | 먼저 해결할 문제 |
| --- | --- | --- |
| P0-1 | 말없이 물에 빠져도 봇이 수면으로 올라간다. | 위험 감지 주기와 이동 제어권 |
| P0-2 | 봇이 중단 사유와 실제 획득량을 구분한다. | 실행기, 작업 큐, 인벤토리 간 결과 불일치 |
| P0-3 | 다른 플레이어가 대화만으로 봇을 멈출 수 없다. | 제어 권한과 모델의 직접 호출 범위 |
| P1 | 봇이 보이는 자원을 찾고, 막히면 다른 방법을 택한다. | 관측 범위와 목표별 진행 판정 |
| P2 | 봇이 인사에 답하고, 재접속 후 거점을 기억한다. | 시선 제어, 대화 속도, 기억의 유효 범위 |

## P0-1. 위험을 매 물리 틱에 확인한다

[인지 초기화](../src/cognitive/index.ts)의 `onTick` 콜백은 비어 있다.
[ReflexManager](../src/cognitive/reflex/reflex-manager.ts)는 신호가 들어오거나 명시적으로 상태를 갱신할 때 행동을 평가한다.
따라서 새 신호가 없는 동안 용암 진입이나 산소 저하를 즉시 감지한다고 보장할 수 없다.
[ReflexRuntime](../src/cognitive/reflex/runtime.ts)은 비동기 행동이 진행 중이면 점수를 비교하기 전에 반환한다.
이 잠금은 식사 중 무기 교체를 막지만, 탈출도 최대 10초의 잠금에 걸릴 수 있다.

1. `ReflexManager.init`에서 `physicsTick`을 한 번 구독하고, `destroy`에서 해제한다.
2. 매 틱 fast-path에서는 [기존 탈출 조건](../src/cognitive/reflex/behaviors/escape-hazard.ts)만 먼저 확인한다. 위험이 없거나 이미 탈출 중이면 전체 `ReflexRuntime.tick()`을 호출하지 않고, 주변 플레이어 목록과 지도는 매 틱 다시 만들지 않는다.
3. 탈출만 진행 중인 식사나 방어를 선점할 수 있게 한다. 일반 피격은 진행 중인 식사를 중단하지 않는다.
4. 모듈 전역 재진입 플래그인 [escape-hazard.ts](../src/cognitive/reflex/behaviors/escape-hazard.ts)의 `escapeInFlight`와 [defend.ts](../src/cognitive/reflex/behaviors/defend.ts)의 `combatInFlight`를 제거한다. 봇·인스턴스별로 현재 행동과 실행 번호를 관리하고, 선점 시 이전 번호를 무효화한다.
5. 탈출 선점 시 `pathfinder.setGoal(null)`만 호출하지 않는다. `bot.deactivateItem()`([식사](../src/cognitive/reflex/behaviors/auto-eat.ts)의 `bot.consume()` 취소), `bot.stopDigging()`(채굴 취소), [전투](../src/skills/combat.ts) `attackEntity`의 `while` 루프 및 `collectNearbyDrops()` 즉시 탈출을 함께 수행한다.
6. 각 비동기 대기 직후와 종료 처리에서 실행 번호를 확인한다. 이전 행동은 새 경로, 이동 키, `reflexEngaged`를 해제할 수 없다.
7. `reflexEngaged === true`인 동안 [Brain](../src/cognitive/conscious/brain.ts)의 `runControlActionWorker`가 `pendingControlActions`의 다음 제어 작업을 시작하지 못하도록 보류 게이트를 둔다. 안전해지면 현재 위치와 남은 목표를 다시 확인하되, 사용자가 중지한 작업은 재개하지 않는다.
8. 익사 탈출 조건을 시나리오에 맞춘다. 현재 `drowning`은 `oxygenLevel <= 6`일 때만 켜지고 산소가 7 이상이 되면 즉시 종료되므로, 수면 부상 직후 다시 가라앉지 않도록 인접 안전 지면 이탈 기준을 함께 확인한다.

[patchedGoto](../src/skills/patched-goto.ts)는 목표 객체가 같은 경우에만 경로를 해제한다.
이 검사를 유지하고, 실행 번호는 경로 밖의 키 입력과 늦게 끝나는 비동기 행동까지 보호한다.
연결 종료 시에는 기존 실행 번호를 모두 무효화한다.

## P0-2. 행동 결과와 실제 획득량을 일치시킨다

| 현재 코드에서 생기는 차이 | 제안하는 판정 |
| --- | --- |
| [아이템 전달](../src/skills/inventory.ts)은 수령 시간 초과와 명시적 중단에 모두 `INTERRUPTED`를 쓴다. | 수령 미확인은 실패로 기록한다. 실제 취소와 구분하고 중복 지급을 막기 위해 자동으로 다시 던지지 않는다. |
| [TaskExecutor](../src/cognitive/action/task-executor.ts)는 중단 이벤트를 내고 `undefined`를 반환한다. [Brain](../src/cognitive/conscious/brain.ts)은 별도 중지 표시가 없으면 성공으로 기록할 수 있다. | 실행기는 종료 상태와 사유를 큐에 명시적으로 전달한다. 큐와 대화는 같은 결과를 읽는다. |
| [채집](../src/skills/actions/collect-block.ts)은 [블록 파괴](../src/skills/blocks.ts)의 반환값을 확인하지 않고, 줍기 절차가 끝나면 수량을 늘린다. | 파괴한 블록 수와 실제로 늘어난 아이템 수를 따로 기록한다. 파괴 실패와 드롭 미회수를 구분한다. |
| [채집 도구](../src/cognitive/action/llm-actions.ts)는 중단 전 수량이 0이면 자원 부족으로, 양수면 수집 결과로 반환한다. | 중단 사유와 부분 획득량을 함께 전달한다. 획득량이 0이어도 중단 사유를 보존한다. |
| [목재 채집](../src/skills/actions/gather-wood.ts)은 `ensurePlanks`가 호출하는 별도 경로다. `breakBlockAt` 반환값을 무시하고 `goToPosition` 결과 객체를 불리언처럼 검사한다. | `PathfindResult.ok`를 명시적으로 검사하고, `collectBlock`과 동일한 파괴·획득 판정 규칙을 적용한다. |
| `breakBlockAt`이 [blocks.ts](../src/skills/blocks.ts)(`boolean` 반환)와 [world-interactions.ts](../src/skills/actions/world-interactions.ts)(`void`/예외)에 이중 구현되어 있다. [pickupNearbyItems](../src/skills/actions/world-interactions.ts)도 `patchedGoto`의 `interrupted`를 확인하지 않는다. | 호출 경로별 동작 계약을 명확히 하고, `pickupNearbyItems`가 `interrupted` 결과를 상위로 전달해 탈출 인터럽트가 유실되지 않게 한다. |

작업 하나에는 종료 결과가 하나만 있다. **공통 실행 결과 봉투**와 **채집 전용 payload**를 분리해 비채집 액션 타입을 오염시키지 않는다.

- **공통 봉투 (`TaskExecutor` · `Brain`)**: `actionId`, `status`(`completed` | `partial` | `cancelled` | `failed`), `reason`, `data`.
- **채집 payload (`data`)**: `requested`, `broken`, `acquiredByItem`.

취소가 확인되면 일부 획득했어도 상태는 `cancelled`다.
명시적인 중지나 선점 근거가 없는 경로 중단은 기존 이동 실패 판정을 유지한다.
큐 등록 응답은 진행 상황으로만 사용한다.

채집은 [기존 재료 확보 로직](../src/skills/actions/ensure.ts)의 인벤토리 집계를 재사용한다.
도구 준비가 끝나면 채굴 직전 수량을 기록한다. 줍기가 끝나면 제한 시간 안에 목표 아이템의 증가분을 확인한다.
원목은 허용한 수종을 합산하고, 광석은 원석처럼 실제로 떨어지는 아이템을 집계한다.
블록 개수로 요청한 작업과 아이템 개수로 요청한 목표는 각각 해당 단위로 판정한다.
반환 형식 변경 시 `ensureMined`, `ensurePlanks`([gather-wood.ts](../src/skills/actions/gather-wood.ts) 경유), [제작 경로](../src/skills/crafting.ts)도 함께 수정한다.

예를 들어 원목 3개 중 1개를 주운 뒤 탈출했다면, 봇은 1개를 확보했다고 답한다.
런타임이 남은 작업을 자동 재개하지는 않는다.
안전해진 뒤 구조화된 부분완료·취소 피드백(`acquired: 1 / requested: 3`, `reason: 'hazard_escape'`)을 [Brain](../src/cognitive/conscious/brain.ts)에 전달하고, LLM이 남은 2개만 다시 계획한다.
도끼 준비나 채집에 의존하는 후속 작업은 조건을 다시 확인한 뒤 실행한다.

## P0-3. 대화와 제어 권한을 분리한다

[채팅 처리](../src/cognitive/index.ts)는 봇 자신의 메시지를 제외한 뒤 `!pause`를 바로 처리한다.
[Mineflayer 코어](../src/libs/mineflayer/core.ts)의 `createCommandChatHandler`도 별도로 채팅의 `#` 명령어를 받아 처리한다.
[계획 실행기](../src/cognitive/conscious/js-planner.ts)의 `botCall`은 금지 목록에 없는 메서드 호출을 허용한다.
또한 `bot.chat` 호출이 [채팅 도구](../src/cognitive/action/llm-actions.ts) 외에 [ensure.ts](../src/skills/actions/ensure.ts), [gather-wood.ts](../src/skills/actions/gather-wood.ts), [brain.ts](../src/cognitive/conscious/brain.ts) 등 여러 곳에 흩어져 있다.
따라서 전용 도구만 고치면 시야 제한, 이동 제어권, 출력 검사를 모든 경로에 적용하기 어렵다.

- 일시 정지와 재개는 기존 설정 `config.bot.masterUsername`(`BOT_MASTER_USERNAME`, [config.ts](../src/composables/config.ts))이 확인된 발화자 또는 [AiriBridge](../src/airi/airi-bridge.ts)의 `spark:command`(`intent: 'pause' | 'resume'`) 같은 신뢰한 제어 채널에만 연결한다.
- [Mineflayer 코어](../src/libs/mineflayer/core.ts)의 `#` 명령어 리스너도 같은 권한 검증을 거치거나 신뢰 제어 채널 외에는 비활성화한다.
- 일반 채팅은 발화자 정보와 함께 외부 데이터로 전달한다.
- 모델에 허용할 `botCall` allowlist와 인자를 명시한다. 관측은 P1의 관측 규칙을, `setControlState`·`lookAt`·`look` 같은 몸 제어 메서드는 P0-1의 제어권 검사를 거친다.
- 모든 `bot.chat` 송신 경로를 단일 송신 래퍼로 모은다. 전송 직전에 각 줄을 검사해 서버 명령(`/`)으로 해석되는 줄을 차단하고, P2의 길이 분할·중복 방지도 같은 래퍼에 둔다.
- [계획 프롬프트](../src/cognitive/conscious/prompts/brain-prompt.md)와 호출 목록을 함께 수정한다. 실행 단계에서도 같은 제한을 적용한다.

## P1. 보이는 정보로 행동하고 진전이 없으면 계획을 바꾼다

### 시야와 소리

[관측 쿼리](../src/cognitive/conscious/query-dsl.ts)는 주변 블록과 엔티티를 거리 기준으로 수집한다.
[웅크리기 이벤트](../src/cognitive/perception/events/definitions/sneak-toggle.ts)는 시야 확보 여부를 항상 참으로 기록한다.
[시선 추적](../src/cognitive/perception/gaze.ts)은 다른 플레이어가 보는 지점을 계산한다. 봇이 그 지점을 볼 수 있는지는 별도로 확인해야 한다.

| 정보 | 판단과 행동에 사용할 범위 |
| --- | --- |
| 현재 시야 | 거리와 시야각으로 후보를 줄인다. 눈높이에서 대상까지 가림 여부를 확인한 뒤 종류와 위치를 제공한다. |
| 가려진 위치 | 미관측으로 표시한다. 빈 공간으로 간주하지 않는다. |
| 과거 관측 | 마지막으로 본 위치와 시점을 표시한다. 채굴이나 상호작용 직전에 대상을 다시 확인한다. |
| 생존과 충돌 계산 | 발밑 위험, 머리 위 막힘, 이동 가능 여부는 로컬에서 계산한다. 가려진 광물의 이름과 좌표는 전달하지 않는다. |

[main.ts](../src/main.ts)에는 패킷·지각 처리로 이벤트 루프가 약 30초 멈추는 현상이 기록되어 있다.
따라서 raycast 시야 검사는 [js-planner.ts](../src/cognitive/conscious/js-planner.ts)의 `within(96).limit(500)` 블록 시드 전체가 아니라 **엔티티와 근거리 노출 블록(`within <= 24~32`)** 으로 상한을 두고, 한 번의 관측 안에서 같은 결과를 재사용한다.
같은 관측 규칙을 계획 입력, `query.blockAt`, [지도](../src/cognitive/conscious/map-renderer.ts), [탐색](../src/skills/exploration.ts), 채집 대상 선택에 적용한다.
투시 성격의 `query.map({ view: 'cross-section' })`는 미관측 구역을 가리거나 제한하고, [계획 프롬프트](../src/cognitive/conscious/prompts/brain-prompt.md)의 기존 안내(벽 통과 직진, 단면도 투시)도 함께 정리한다.
광맥은 블록을 하나 캘 때마다 새로 드러난 면을 확인한다.
현재 `src/cognitive/perception/events/definitions/`에는 소리 이벤트 정의가 없으므로, **시각 차폐를 먼저 구현하고 방향성 소리 힌트는 후속 작업으로 분리**한다.

### 반복 실패와 이동

[경로 탐색](../src/skills/patched-goto.ts)은 1초 간격으로 진전을 확인한다. 경로 계산 중이 아니면 정체 3회에 경로를 다시 요청하고, 6회에 종료한다.
Brain에는 행동 없는 후속 판단과 연속 오류에 대한 제한이 있다. 별도로 여러 작업에 걸친 목표 진행량을 추적한다.

- **목표 식별 키**는 정규화된 `(tool, target)`으로 정의하고, 새로운 플레이어 요청으로 목표가 바뀌면 초기화한다.
- 같은 목표 키에서 종료한 작업만 센다. 이동은 목표 접근이나 새 구역 발견, 채집은 목표 아이템 증가를 진전으로 본다.
- 진전이 3회 연속 없으면 접근 방향이나 도구를 바꾼다. 5회째에는 같은 요청을 차단하고 한 번만 재계획한다.
- 재계획 후에도 같은 조건이면 멈추고 막힌 이유를 알린다. 진전이 있거나 목표가 바뀌면 횟수를 초기화한다.
- 사용자 취소와 위험 탈출은 실패 횟수에서 제외한다. 기존 오류 제한이 이미 실행을 멈췄다면 추가 판단을 요청하지 않는다.

탐색은 현재의 48블록 제한과 굴착·발판 금지를 유지한다.
일반 이동에서는 내리막과 모서리 코스로 기본값과 기술 분석의 `placeCost = 12`를 비교한다.
도달률이 떨어지지 않고 불필요한 설치가 줄어들 때만 채택한다.

## P2. 동료처럼 반응하고 기억한다

- [웅크리기 감지 규칙](../src/cognitive/perception/rules/social/teabag.yaml)을 재사용한다. 현재 임계치(`threshold: 6`, `window: 1s`)는 체감 반응에 맞춰 추후 튜닝 대상으로 둔다. 눈앞의 플레이어가 인사하고 봇이 한가하면 상대를 향해 천천히 고개를 돌리고 한 번 화답한다.
- 이동이나 전투가 시작되면 인사를 취소한다. 상대별 대기 시간을 두고, 길을 막을 때만 안전한 옆 칸으로 비킨다.
- 채팅은 기존처럼 이동 큐와 분리한다. P0-3의 단일 송신 래퍼를 통해 긴 답변은 150자 이내로 나누고 같은 문장을 연속 전송하지 않는다. 위험 알림과 중지는 지연시키지 않는다.
- 현재의 대화 이력과 `persistedMem`은 실행 중에 유지된다. Mineflayer는 바닐라 월드 이름을 직접 알 수 없으므로, 재접속용 저장 키는 `(host, port, botUsername, dimension, hashedSeed?)` 조합으로 분리한다.

| 기억 | 저장 예시 | 다시 사용할 조건 |
| --- | --- | --- |
| 공간 | 사용자가 지정한 집, 마지막으로 확인한 상자 | 같은 월드와 차원에서만 조회한다. 상자 내용은 열어서 다시 확인한다. |
| 일화 | 함께 완료한 목표와 중단 사유 | 현재 목표와 관련된 요약만 불러온다. 원문 채팅과 매 틱의 센서 값은 제외한다. |
| 절차 | 도구 부족으로 실패한 채굴과 성공한 준비 순서 | 현재 재료와 도구를 확인한다. 과거 실행 코드는 저장하거나 재실행하지 않는다. |

먼저 거점 하나의 저장과 복원을 확인한다. 저장소 선정과 모델 분리는 Fabric 전환 범위와 실제 호출량을 확인한 뒤 결정한다.
모델 비용은 같은 과제의 완료당 호출 수, 입력·출력 토큰 수, 첫 응답 시간을 비교한다.
시각 모델은 건축 외관처럼 텍스트 관측으로 답하기 어려운 요청에만 별도로 평가한다.

## 검증 순서와 완료 기준

아래 수치는 제안한 합격 기준이다. 먼저 모의 모델과 가짜 시간으로 같은 사건 순서를 재생한다.
그다음 신뢰하는 로컬 테스트 서버에서 같은 월드, 장비, 시작 위치로 변경 전후를 비교한다.

| 시험 | 입력 | 합격 기준 |
| --- | --- | --- |
| 무신호 탈출 | 모델 응답을 5초 늦추고, 식사 중 산소를 탈출 기준 아래로 낮춘다. | 다음 물리 틱까지 탈출을 시작한다. 늦게 끝난 식사가 탈출 제어권을 해제하지 않는다. |
| 일반 피격 | 식사 중 위험 지형 없이 공격받는다. | 식사가 끝나기 전에 무기를 다시 장착하지 않는다. |
| 취소와 복구 | 채집 중 탈출한 경우와 사용자가 직접 중지한 경우를 비교한다. | 종료 결과는 각각 1건이다. 사용자 중지 후 자동 재개는 0건이다. |
| 획득량 | 파괴 실패, 드롭 미회수, 3개 중 1개 회수, 전량 회수를 재생한다. | 보고 수량은 각각 0, 0, 1, 3이다. 미완료 작업을 전량 완료로 보고하지 않는다. |
| 접근 권한 | 일반 채팅으로 `!pause`·`#` 명령어를 보내고, 허용하지 않은 `botCall` 직접 호출을 시도한다. | 상태 변경이 없다. `masterUsername` 또는 `AiriBridge` 채널의 중지는 작동한다. |
| 가림 | 벽 뒤에 광물과 플레이어를 둔 뒤 벽을 제거한다. | 제거 전에는 좌표 노출과 인사 반응이 없다. 제거 후 시야에 들어오면 관측한다. |
| 반복과 재접속 | 같은 목표가 5회 막힌 뒤 재접속한다. | 재계획은 1회다. 재접속 후 `physicsTick` 위험 감지 구독은 1개이며, 다른 서버·차원의 거점을 읽지 않는다. |

첫 변경은 [반사 관리자 테스트](../src/cognitive/reflex/reflex-manager.test.ts), [반사 런타임 테스트](../src/cognitive/reflex/runtime.test.ts), [탈출 행동 테스트](../src/cognitive/reflex/behaviors/escape-hazard.test.ts), [식사 행동 테스트](../src/cognitive/reflex/behaviors/auto-eat.test.ts), [방어 행동 테스트](../src/cognitive/reflex/behaviors/defend.test.ts)에 무신호 탈출, 선점 중단(`consume`/`dig`/`combat`), 늦은 종료, 재접속 중복 구독 방지 사례를 추가하는 것이다.
다음으로 [실행기 테스트](../src/cognitive/action/task-executor.test.ts), [액션 테스트](../src/cognitive/action/llm-actions.test.ts), [작업 큐 테스트](../src/cognitive/conscious/brain.test.ts), [계획 실행기 테스트](../src/cognitive/conscious/js-planner.test.ts), [인벤토리 테스트](../src/skills/inventory.test.ts)에서 공통 종료 결과, 획득량, `botCall` allowlist, 수령 미확인 실패를 확인한다.
[이동 테스트](../src/skills/navigation.test.ts)의 경로 교체와 정체 복구 사례는 계속 통과해야 한다.

현재 설치본은 Mineflayer 4.39.1과 [저장소 패치](../../../patches/mineflayer-pathfinder.patch)를 적용한 pathfinder 2.4.5다.
설치된 pathfinder에서 `createHuman`을 확인하지 못했다. 초기 개선은 현재 버전으로 진행한다.
향후 교체 후보는 특정 커밋으로 고정하고, 같은 코스에서 기존 패치의 용암 회피와 끼임 복구까지 확인한다.
