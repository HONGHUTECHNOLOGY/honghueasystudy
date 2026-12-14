<template>
	<div class="page-narrow">
		<PluginMount
			v-if="plugin"
			:plugin="plugin"
		/>
		<a-empty
			v-else
			description="插件未安装或已卸载"
		/>
	</div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import PluginMount from '../../components/plugins/PluginMount.vue';
import { pluginById } from '../../plugins/registry';

const route = useRoute();
const plugin = computed(() => pluginById(String(route.meta.pluginId || '')));
</script>

<style scoped lang="less">
.page-narrow {
	max-width: 880px;
	margin: 0 auto;
	padding: 24px 20px 40px;
}
</style>
