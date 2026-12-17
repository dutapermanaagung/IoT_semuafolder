use azure_core::credentials::Secret;
use azure_data_cosmos::clients::ContainerClient;
use azure_data_cosmos::feed::FeedScope;
use azure_data_cosmos::{AccountEndpoint, AccountReference, CosmosClient, RoutingStrategy};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

use crate::models::{
    AlarmEvent, DeadLetterRecord, DeviceState, FirmwareRegistryItem, InferenceRecord,
    OtaStatusRecord, Sampling,
};

#[derive(Clone)]
pub struct CosmosRepo {
    container: ContainerClient,
}

impl CosmosRepo {
    pub async fn new(
        endpoint: String,
        key: String,
        database: String,
        container: String,
    ) -> anyhow::Result<Self> {
        let account_endpoint: AccountEndpoint = endpoint.parse()?;
        let secret_key = Secret::new(key);

        let account = AccountReference::with_authentication_key(account_endpoint, secret_key);

        let client = CosmosClient::builder()
            .build(account, RoutingStrategy::ProximityTo("Southeast Asia".into()))
            .await?;

        let database_client = client.database_client(database);
        let container_client = database_client.container_client(container, None).await?;

        Ok(Self {
            container: container_client,
        })
    }

    #[allow(dead_code)]
    pub async fn insert(&self, item: &Sampling) -> anyhow::Result<()> {
        let pk = item
            .device_id
            .clone()
            .unwrap_or_else(|| "esp32s3-device-01".to_string());

        self.container
            .create_item(pk, &item.id, item.clone(), None)
            .await?;
        Ok(())
    }

    pub async fn list_by_type(&self, coffee_type: &str) -> anyhow::Result<Vec<Sampling>> {
        let lower = coffee_type.to_lowercase();
        let query = format!(
            "SELECT * FROM c WHERE (c.data.coffee_type = '{lower}' OR LOWER(c.data.coffee_type) = '{lower}') ORDER BY c.timestamp DESC"
        );

        let mut pager = self
            .container
            .query_items::<Sampling>(&query, FeedScope::full_container(), None)
            .await?;

        let mut output = Vec::new();
        while let Some(item_result) = pager.next().await {
            output.push(item_result?);
        }

        Ok(output)
    }

    pub async fn create_doc<T: Serialize + Send + Sync>(
        &self,
        pk: &str,
        id: &str,
        doc: &T,
    ) -> anyhow::Result<()> {
        self.container
            .create_item(pk.to_string(), id, doc, None)
            .await?;
        Ok(())
    }

    pub async fn upsert_doc<T: Serialize + Send + Sync>(
        &self,
        pk: &str,
        id: &str,
        doc: &T,
    ) -> anyhow::Result<()> {
        self.container
            .upsert_item(pk.to_string(), id, doc, None)
            .await?;
        Ok(())
    }

    pub async fn exists_inference_msg(
        &self,
        device_id: &str,
        msg_id: &str,
    ) -> anyhow::Result<bool> {
        let query = format!(
            "SELECT TOP 1 c.id FROM c WHERE c.doc_type = 'inference' AND c.device_id = '{device_id}' AND c.msg_id = '{msg_id}'"
        );
        let mut pager = self
            .container
            .query_items::<serde_json::Value>(&query, FeedScope::full_container(), None)
            .await?;
        Ok(pager.next().await.is_some())
    }

    pub async fn list_inference(
        &self,
        include_synthetic: bool,
        device_id: Option<&str>,
        limit: usize,
    ) -> anyhow::Result<Vec<InferenceRecord>> {
        let mut clauses = vec!["c.doc_type = 'inference'".to_string()];
        if !include_synthetic {
            clauses.push("c.synthetic = false".to_string());
        }
        if let Some(dev) = device_id {
            clauses.push(format!("c.device_id = '{}'", dev));
        }
        let query = format!(
            "SELECT TOP {} * FROM c WHERE {} ORDER BY c.ts_effective DESC",
            limit.clamp(1, 1000),
            clauses.join(" AND ")
        );
        self.query_list::<InferenceRecord>(&query).await
    }

    pub async fn list_devices(&self) -> anyhow::Result<Vec<DeviceState>> {
        let query =
            "SELECT * FROM c WHERE c.doc_type = 'device_state' ORDER BY c.last_seen DESC";
        self.query_list::<DeviceState>(query).await
    }

    pub async fn list_dead_letters(&self, limit: usize) -> anyhow::Result<Vec<DeadLetterRecord>> {
        let query = format!(
            "SELECT TOP {} * FROM c WHERE c.doc_type = 'dead_letter' ORDER BY c.received_at DESC",
            limit.clamp(1, 500)
        );
        self.query_list::<DeadLetterRecord>(&query).await
    }

    pub async fn list_alarms(&self, limit: usize) -> anyhow::Result<Vec<AlarmEvent>> {
        let query = format!(
            "SELECT TOP {} * FROM c WHERE c.doc_type = 'alarm' ORDER BY c.ts DESC",
            limit.clamp(1, 500)
        );
        self.query_list::<AlarmEvent>(&query).await
    }

    pub async fn list_ota_status(&self) -> anyhow::Result<Vec<OtaStatusRecord>> {
        let query =
            "SELECT * FROM c WHERE c.doc_type = 'ota_status' ORDER BY c.updated_at DESC";
        self.query_list::<OtaStatusRecord>(query).await
    }

    pub async fn list_ota_registry(&self) -> anyhow::Result<Vec<FirmwareRegistryItem>> {
        let query =
            "SELECT * FROM c WHERE c.doc_type = 'firmware_registry' ORDER BY c.uploaded_at DESC";
        self.query_list::<FirmwareRegistryItem>(query).await
    }

    async fn query_list<T>(&self, query: &str) -> anyhow::Result<Vec<T>>
    where
        T: for<'de> Deserialize<'de> + Send + 'static,
    {
        let mut pager = self
            .container
            .query_items::<T>(query, FeedScope::full_container(), None)
            .await?;

        let mut output = Vec::new();
        while let Some(item_result) = pager.next().await {
            output.push(item_result?);
        }
        Ok(output)
    }
}
