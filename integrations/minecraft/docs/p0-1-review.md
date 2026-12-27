# P0-1 검토 결과

[개선안](improvement-plan.md)의 P0-1 첫 검토에서는 기존 8건의 해결을 확인하고 목재 채집 중 탈출 문제 1건을 재현했다. 현재 코드에서는 해당 문제가 재현되지 않았다.

## 현재 코드 재검증

원목과 판자가 없는 모의 봇으로 `ensurePlanks()`를 실행했다. 목재로 이동할 경로가 설정되자 산소를 20에서 4로 낮추고 `physicsTick`을 발생시켰다. 탈출이 제어권을 가져간 상태에서 `ensurePlanks()`는 `INTERRUPTED`로 끝났다. 이후 채굴, 줍기, 새 경로 설정은 모두 0회였으며, 목재 탐색은 최초 1회로 끝났다. [회귀 테스트](../src/skills/navigation.test.ts#L414) · [검사 항목](../src/skills/navigation.test.ts#L520)

현재 `gatherWood()`는 이동 직후 취소 신호를 확인한다. 이동에 실패한 경우에도 `destinationReached.ok`로 채굴 단계 진입을 차단한다. [현재 이동 결과 검사](../src/skills/actions/gather-wood.ts#L149)

| 검사 | 결과 |
| --- | --- |
| `vitest run --pool=threads`의 `navigation`, `collect-block`, `reflex-manager`, `escape-hazard` 테스트 | 4개 파일, 48개 통과 |
| `vitest run --pool=threads src/skills/combat.test.ts` | 7개 통과 |
| `vitest run --pool=threads src/cognitive/conscious/brain.test.ts -t 'reflexEngaged\|following an escape\|oxygen recovers\|hazard_escape'` | 6개 통과, 필터로 48개 제외 |

검증은 로컬 모의 봇과 자동화 테스트에서 진행했다. 실제 Minecraft 서버 플레이는 검증하지 않았다.

## 이전 재현 기록

### P0. 탈출 중 목재 채굴이 시작됨

1. 원목과 판자가 없는 봇을 물속에 두고 산소를 20으로 설정한다.
2. 인접한 원목을 대상으로 `ensurePlanks(mineflayer, 4)`를 호출한다.
3. `gatherWood()`가 이동 경로를 설정하면 산소를 4로 낮추고 `physicsTick`을 발생시킨다.

모의 실행에서 이동 결과는 `interrupted`였다. 이후 산소가 4이고 `reflexEngaged`가 참인 상태에서 `bot.dig()`가 한 번 호출됐다.

`gatherWood()`는 `if (!destinationReached)`로 결과 객체를 검사한다. 실패 결과도 객체이므로 채굴 단계까지 진행한다. [gather-wood.ts:56](../src/skills/actions/gather-wood.ts#L56)

#### 당시 수정 방향과 합격 기준

- `destinationReached.ok`와 `reason`을 확인한다. `interrupted`이면 반복문을 종료하고 호출자에게 중단을 전달한다.
- `ensurePlanks()`에서 `gatherWood()`, 블록 파괴, 아이템 줍기까지 취소 신호를 전달한다. 예외 처리에서도 중단 사유를 보존한다. [ensure.ts:57](../src/skills/actions/ensure.ts#L57)
- 위 상황을 회귀 테스트로 추가한다. 선점 이후 기존 목재 작업의 채굴, 줍기, 새 경로 설정, 재시도 횟수가 모두 0이어야 한다.

## 해결된 추가 3건의 이전 재현 기록

### P0. 재료 확보 작업이 탈출 중 새 이동을 시작함

`collectBlock()`은 중단 시 수량 0을 반환한다. `ensureMined()`는 이 값을 받아 `moveAway()`를 호출한다. 모의 실행에서 산소가 4이고 `reflexEngaged`가 참인 동안 새 경로가 생성됐다. [ensure.ts:280](../src/skills/actions/ensure.ts#L280)

`ensureMined()`까지 취소를 전달한다. 채집이 취소되면 이동과 재시도를 중단한다.

### P0. 채굴 도구 장착 중 선점되어도 채굴이 시작됨

`collectBlock()`은 `breakBlockAt()`이 끝난 뒤 취소를 확인한다. 내부 `breakInSurvival()`은 도구 장착이 끝나면 `bot.dig()`를 호출한다. 모의 실행에서는 장착 중 탈출이 시작된 뒤에도 산소가 4인 상태에서 채굴을 시작했다. [blocks.ts:79](../src/skills/blocks.ts#L79) · [collect-block.ts:176](../src/skills/actions/collect-block.ts#L176)

`breakBlockAt()`과 `breakInSurvival()`에 취소 신호를 전달한다. 비동기 이동과 장착 직후, 채굴을 시작하기 전에 취소를 확인한다.

### P1. 물리 틱 사이에 위험이 해소되면 대기 작업이 재개되지 않음

산소가 6인 상태에서 작업을 등록하고 다음 물리 틱 전에 7로 회복시켰다. 큐는 위험을 감지해 작업 시작을 보류했다. 다음 틱에는 이미 위험이 해소돼 탈출 행동과 `reflexEngaged` 변경 알림이 발생하지 않았다. 이후 10틱이 지나도 대기 작업 1개가 남았다. [reflex-manager.ts:198](../src/cognitive/reflex/reflex-manager.ts#L198) · [brain.ts:1238](../src/cognitive/conscious/brain.ts#L1238)

위험 상태가 큐를 보류하게 했다면, 위험 해소 시에도 작업 재개 조건을 평가한다.

## 기존 5건 재검증

| 항목 | 수정본에서 확인한 동작 |
| --- | --- |
| 탈출 시간 초과 | 위험이 해소된 뒤에만 대기 작업을 시작했다. |
| 아이템 줍기 중 선점 | 탈출 시작 후 새 줍기 경로를 만들지 않았다. |
| 무기 장착 중 취소 | 장착이 끝난 뒤 공격 호출이 0회였다. |
| 연결 종료 | 대기 중인 이동 작업의 실행을 차단했다. |
| 일시정지 해제 | 탈출 완료 후 일시정지를 해제하자 큐가 재개됐다. |

## 최종 검증 결과

| 검사 | 결과 |
| --- | --- |
| `pnpm -F @proj-airi/minecraft-bot typecheck` | 통과 |
| `pnpm -F @proj-airi/minecraft-bot exec vitest run` | 36개 파일, 348개 테스트 통과 |
| `pnpm lint --ignore-pattern tech.md.md --ignore-pattern "logs/**"` | 오류 123개, 경고 60개 |
| `node --no-node-snapshot --import tsx --input-type=module` 모의 실행 | 기존 8건 해결 확인, 목재 채집 문제 1건 재현 |

검증 범위는 로컬 모의 봇이다. 실제 서버 플레이 검증은 남아 있다.

## 이전 검토 기록

아래 5건은 수정 전 코드에서 재현했다.

### P0. 탈출 실패 후에도 작업 큐가 재개됨

[escape-hazard.ts:241](../src/cognitive/reflex/behaviors/escape-hazard.ts#L241) · [brain.ts:417](../src/cognitive/conscious/brain.ts#L417)

6초의 탈출 제한 시간이 지나면 위험 상태가 유지되어도 `reflexEngaged`가 해제된다. 모의 실행에서 산소가 4인 상태에서 대기 중이던 `goToPlayer`가 실행됐다.

탈출 시도 종료와 안전 상태 도달을 구분한다. 위험이 지속되면 작업 큐를 계속 보류한다.

### P0. 채집 작업이 탈출 중 이동 제어권을 다시 가져감

[world-interactions.ts:453](../src/skills/actions/world-interactions.ts#L453)

`pickupNearbyItems()`가 `patchedGoto()`의 중단 결과를 확인하지 않는다. 모의 실행에서 위험 선점 후에도 산소가 4인 상태에서 줍기 경로가 다시 생성됐다.

채집과 줍기에도 `AbortSignal`을 전달한다. 이동 중단 및 비동기 대기 직후 취소 상태를 확인해 종료한다. 실제 획득량 판정은 P0-2 범위다.

### P0. 무기 장착 중 중단된 전투가 다시 시작됨

[combat.ts:168](../src/skills/combat.ts#L168) · [combat.ts:197](../src/skills/combat.ts#L197)

`interrupt` 리스너가 무기 장착 이후에 등록된다. LLM이 요청한 공격에는 외부 `AbortSignal`도 전달되지 않는다. 무기 장착 중 인터럽트를 발생시키자 장착 완료 후 `pvp.attack()`이 한 번 실행됐다.

첫 번째 `await` 전에 취소 처리를 등록한다. 각 비동기 단계가 끝나면 취소 상태를 확인한다.

### P1. 연결 종료가 작업 재개 신호로 처리됨

[runtime.ts:147](../src/cognitive/reflex/runtime.ts#L147) · [brain.ts:417](../src/cognitive/conscious/brain.ts#L417)

연결 종료 시 `invalidateAllRuns()`가 `reflexEngaged`를 해제한다. Brain은 이를 정상적인 행동 종료로 처리한다. 모의 실행에서 `end` 이벤트 직후 대기 중인 이동 작업이 실행됐다.

연결 상태를 먼저 무효화한다. 연결 종료와 정상적인 제어권 반환을 구분한다.

### P1. 일시정지 해제 후 작업 큐가 멈춤

[brain.ts:500](../src/cognitive/conscious/brain.ts#L500)

탈출 행동이 작업 큐를 보류한 뒤 `!pause`를 실행한다. 탈출이 끝난 뒤 일시정지를 해제해도 작업자가 다시 시작되지 않았다. 모의 실행에서 대기 작업 1개가 그대로 남았다.

`setPaused(false)`에서도 작업 재개 조건을 확인한다.

### 수정 전 검증 결과

| 검사 | 결과 |
| --- | --- |
| `pnpm -F @proj-airi/minecraft-bot typecheck` | 통과 |
| `pnpm -F @proj-airi/minecraft-bot exec vitest run` | 36개 파일, 337개 테스트 통과 |
| `pnpm lint --ignore-pattern tech.md.md --ignore-pattern "logs/**"` | 오류 123개, 경고 50개 |
| `node --no-node-snapshot --import tsx --input-type=module` 모의 실행 | 위 5건 재현 |

