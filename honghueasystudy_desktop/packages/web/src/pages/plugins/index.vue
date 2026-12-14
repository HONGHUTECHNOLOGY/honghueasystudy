<template>
	<div class="plugins-page app-page">
		<PluginManagerPanel />
	</div>
</template>

<script setup lang="ts">
import PluginManagerPanel from '../../components/plugins/PluginManagerPanel.vue';
</script>

<style scoped lang="less">
.plugins-page {
	max-width: 960px;
	margin: 0 auto;
	padding: 28px 24px 48px;
}
</style>
