<template>
  <div class="profiles-scroll af-scroll">
    <div class="profiles">
      <h1 class="page-title">技术选型组合</h1>
      <p class="page-subtitle">已认证的前后端技术栈底座及各组合静态选型说明。</p>
      <el-alert v-if="error" :title="error" type="error" :closable="false" data-testid="profiles-error" class="err-box" />

      <div class="profiles-card">
        <el-table v-loading="loading" :data="options" class="options">
          <el-table-column label="组合" min-width="170">
            <template #default="{ row }">
              <span class="af-mono">{{ row.profile_id }}@{{ row.profile_version }}</span>
              <el-tag v-if="row.recommended" type="success" size="small" class="tag">推荐</el-tag>
            </template>
          </el-table-column>
          <el-table-column prop="frontend_language" label="前端" width="110" />
          <el-table-column prop="orm" label="ORM" width="125" />
          <el-table-column label="选型说明与特点" min-width="320">
            <template #default="{ row }">
              <div class="static-desc" data-testid="profile-static-desc">
                <SafeText :text="staticSummary(row)" />
              </div>
              <div v-for="note in row.notes" :key="note" class="note">
                <SafeText :text="note" />
              </div>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';

import { profilesApi } from '@/api/client';
import type { ProfileOption } from '@/api/types';
import SafeText from '@/components/SafeText.vue';
import { setActiveHeaderContext } from '@/stores/workspace';

const PROFILE_STATIC_DESCRIPTIONS: Record<string, string> = {
  'demo-ts-mp':
    'TypeScript 强类型前端 + MyBatis-Plus，单表 CRUD 零样板代码、类型安全度高，适合中大型后台与团队协作（默认推荐）。',
  'demo-js-mp':
    'JavaScript 轻量前端 + MyBatis-Plus，上手门槛低、迭代快，适合快速原型验证与轻量管理系统。',
  'demo-ts-mb':
    'TypeScript 前端 + 原生 MyBatis，SQL 显式可控，适合复杂多表查询与精细性能调优场景。',
  'demo-js-mb':
    'JavaScript 前端 + 原生 MyBatis，结构简洁直观、SQL 显式清晰，适合传统 Java Web 团队直接维护。',
};

const options = ref<ProfileOption[]>([]);
const loading = ref(false);
const error = ref('');

function staticSummary(option: ProfileOption): string {
  return (
    PROFILE_STATIC_DESCRIPTIONS[option.profile_id] ??
    `Vue 3 (${option.frontend_language ?? 'TypeScript'}) + Spring Boot (${option.orm ?? 'MyBatis-Plus'}) 认证全栈技术底座。`
  );
}

async function load(): Promise<void> {
  loading.value = true;
  setActiveHeaderContext({
    projectName: '技术选型组合',
    stageLabel: '',
    cost: null,
  });
  try {
    options.value = await profilesApi.list();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加载失败';
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<style scoped>
.profiles-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 22px;
}
.profiles {
  max-width: 920px;
  margin: 0 auto;
}
.err-box {
  margin-bottom: 14px;
}
.profiles-card {
  border-radius: 12px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  padding: 12px;
}
.tag {
  margin-left: 8px;
}
.static-desc {
  font-size: 12.5px;
  color: var(--af-fg);
  line-height: 1.5;
  margin-bottom: 4px;
}
.note {
  font-size: 11.5px;
  color: var(--af-muted);
  line-height: 1.45;
}
</style>
