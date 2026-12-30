# Aviz to-do app

A small to-do list for learning Docker and Amazon ECS. It runs on your laptop with one command, and on AWS with one CloudFormation template.

It is the project of **Lab 28-E** (run it on Amazon ECS) and **Lab 33-C** (bring every push to ECS with GitHub Actions) in the *DevOps Handbook* of [Aviz Academy](https://avizacademy.com).

<img src="docs/app.png" alt="The to-do list with three tasks" width="520">

## What is inside

One container with two programs, and nothing that must be kept:

| Part | What it does |
|---|---|
| nginx, port 80 | Serves the web pages. Sends everything under `/api/` to Node.js. Answers the health check `/healthz` itself |
| Node.js, port 3000 | The API. Only nginx, in the same container, can call it |
| Amazon DynamoDB | Keeps the tasks |
| Amazon EFS | A shared disk with the web pages, so that all containers show the same ones |

## Run it on your laptop

You need Docker with Compose, for example Docker Desktop. You do not need an AWS account: the database is DynamoDB Local, a small program for tests.

```bash
git clone https://github.com/avizway1/aviz-lab-todo.git
cd aviz-lab-todo
docker compose up --build
```

Open <http://localhost:8080> and add a task.

| Command | What it does |
|---|---|
| `docker compose run --rm test` | Calls every part of the API once |
| `docker compose logs -f todo` | Shows the log of the app |
| `docker compose down` | Stops everything. The tasks stay |
| `docker compose down --volumes` | Stops everything and deletes the tasks |

## Run it on AWS

![The app on AWS: a load balancer in public subnets, two containers in private subnets, DynamoDB and EFS](docs/aws.png)

> **This costs money while it runs**, mostly the NAT gateway and the load balancer. Delete the stack when you have finished.

The template [`aws/aviz-lab-todo.yaml`](aws/aviz-lab-todo.yaml) makes 36 resources: the network, the load balancer, the table, the disk, the roles, and an ECS service on Fargate with two containers. Lab 28-E explains every step with pictures. In short:

1. Create a private repository `aviz-lab-todo` in Amazon ECR.

2. Build the image and push it. Put your own account number in the first line:

   ```bash
   REGISTRY=111122223333.dkr.ecr.ap-south-1.amazonaws.com
   aws ecr get-login-password --region ap-south-1 | docker login --username AWS --password-stdin $REGISTRY
   docker build --platform linux/amd64 -t $REGISTRY/aviz-lab-todo:1.0 .
   docker push $REGISTRY/aviz-lab-todo:1.0
   ```

   The template runs on Intel processors. `--platform linux/amd64` matters on a Mac with an M chip. Without it the containers stop with `exec format error`.

3. Create the stack:

   ```bash
   aws cloudformation deploy --region ap-south-1 --stack-name aviz-lab-todo \
     --template-file aws/aviz-lab-todo.yaml --capabilities CAPABILITY_NAMED_IAM \
     --parameter-overrides ImageUri=$REGISTRY/aviz-lab-todo:1.0
   ```

4. Read the address of the app:

   ```bash
   aws cloudformation describe-stacks --region ap-south-1 --stack-name aviz-lab-todo \
     --query 'Stacks[0].Outputs[0].OutputValue' --output text
   ```

**Clean up.** This deletes the app with all its tasks, and then the images:

```bash
aws cloudformation delete-stack --region ap-south-1 --stack-name aviz-lab-todo
aws cloudformation wait stack-delete-complete --region ap-south-1 --stack-name aviz-lab-todo
aws ecr delete-repository --region ap-south-1 --repository-name aviz-lab-todo --force
```

**There is no login.** Everybody who knows the address can read, change and delete the tasks. Use it for learning, and do not write anything private into it.

## Settings

All of them are environment variables of the container.

| Name | If you do not set it | Meaning |
|---|---|---|
| `DDB_TABLE` | `aviz-lab-todo` | The table. The app makes it if it is missing and if it has the right to |
| `AWS_REGION` | `ap-south-1` | The Region of the table |
| `DDB_ENDPOINT` | empty | Only for DynamoDB Local. Empty means the real Amazon DynamoDB |
| `TIME_ZONE` | `Asia/Kolkata` | Decides when a new day begins, for "due today" and "overdue" |
| `SEED_WEB_ROOT` | `ifempty` | When the web pages are copied to the disk: `ifempty`, `always` or `never` |

**A new image, but the old pages?** The pages are on the shared disk, and the disk is not empty any more. Set `SEED_WEB_ROOT` to `always`. Then the pages of the image replace those on the disk at every start.

## The API

| Method and path | What it does |
|---|---|
| `GET /api/tasks` | All tasks. Also with `?status=pending` or `?status=completed` |
| `GET /api/tasks/ID` | One task |
| `POST /api/tasks` | A new task: `title` and `dueDate` are needed, `description` is not |
| `PUT /api/tasks/ID` | Changes the fields that you send |
| `PATCH /api/tasks/ID/toggle` | From pending to completed, and back |
| `DELETE /api/tasks/ID` | Deletes the task |

```bash
curl -X POST http://localhost:8080/api/tasks -H 'Content-Type: application/json' \
  -d '{"title":"Pack the orders","description":"Rice and lamps first","dueDate":"2027-01-02"}'
```

## The files

| File | What it is |
|---|---|
| `Dockerfile` | The image, in two stages |
| `docker-entrypoint.sh` | Fills the disk with the pages, then starts the two programs |
| `nginx/default.conf` | The settings of nginx |
| `server.js` | The API |
| `public/` | The web pages |
| `compose.yaml` | The app and its database on your laptop |
| `test/` | The tests |
| `aws/aviz-lab-todo.yaml` | The template for AWS |

## If something does not work

| What you see | Why, and what to do |
|---|---|
| "The tasks could not be loaded. The database did not answer." | The page works, the API cannot reach the table. Read the log. `AccessDeniedException` means: the task role has no right for this table |
| `502 Bad Gateway` for `/api/tasks` | nginx runs, Node.js is not ready yet. Wait a few seconds, then read the log |
| `exec format error` | The image was built for another processor. Build it with `--platform linux/amd64` |
| `port is already allocated` | Another program uses port 8080. Change `"8080:80"` in `compose.yaml`, for example to `"8090:80"` |

## Every push goes to ECS

The workflow [`.github/workflows/ecs-capstone.yaml`](.github/workflows/ecs-capstone.yaml) is the capstone of the class: it builds the image, pushes it to ECR, makes a new revision of the task definition, updates the service, and waits until the new version runs. Lab 33-C explains it line by line.

Work in your own fork, and first run the app on AWS as above. In your fork the workflow needs:

| Kind | Name | Value |
|---|---|---|
| Secret | `AWS_ROLE_ARN` | The ARN of a role that trusts your fork (OIDC) |
| Variable | `AWS_REGION` | `ap-south-1` |
| Variable | `ECR_REPO_NAME` | `aviz-lab-todo` |
| Variable | `ECS_CLUSTER_NAME` | `aviz-lab-todo-cluster` |
| Variable | `ECS_SERVICE_NAME` | `aviz-lab-todo-service` |
| Variable | `ECS_CONTAINER_NAME` | `todo` |
| Variable | `ECS_TASK_DEF_NAME` | `aviz-lab-todo` |

Before you delete the stack, switch the workflow off: `gh workflow disable ecs-capstone.yaml`.
